#!/usr/bin/env python3
"""Isolated HTTPS media fixture and three-origin harness for the 0.17.1 pilot.

This module only creates synthetic localhost fixtures under a temporary directory.
It never touches real providers, production routes, accounts, or persistent keys.
It serves the original audio/video fixtures plus eight exact channel aliases that
reuse the same synthetic assets. It can run directly or be imported by ``qa.py``.
"""

from __future__ import annotations

import argparse
import http.client
import http.server
import json
import os
import posixpath
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

AUDIO_PATH = "/tone.wav"
HLS_MASTER_PATH = "/master.m3u8"
HLS_KEY_ROUTE = "/keys/pilot.key"
HLS_VARIANTS = (
    ("low", 160, 90, 240_000, 200_000),
    ("high", 320, 180, 700_000, 600_000),
)
AUDIO_DURATION_SECONDS = 12
HLS_DURATION_SECONDS = 20
HLS_SEGMENT_SECONDS = 2
HLS_IV_HEX = "00000000000000000000000000000001"
MAX_API_BODY = 1_048_576
CHANNEL_MEDIA_ITEMS = (
    ("live-1", "/live-1.m3u8", "live"),
    ("live-2", "/live-2.m3u8", "live"),
    ("vod-1", "/vod-1.m3u8", "vod"),
    ("vod-2", "/vod-2.m3u8", "vod"),
    ("music-1", "/music-1.wav", "music"),
    ("music-2", "/music-2.wav", "music"),
    ("radio-1", "/radio-1.wav", "radio"),
    ("radio-2", "/radio-2.wav", "radio"),
)
CHANNEL_MEDIA_PATHS = {item_id: path for item_id, path, _ in CHANNEL_MEDIA_ITEMS}
CHANNEL_MEDIA_BY_PATH = {path: (item_id, family) for item_id, path, family in CHANNEL_MEDIA_ITEMS}
LIVE_HLS_WINDOW_SEGMENTS = 4
LIVE_VARIANT_RE = re.compile(r"^/hls/(low|high)/(live-[12])\.m3u8$")
RADIO_LIMITATION = (
    f"radio-1/radio-2 reuse the finite {AUDIO_DURATION_SECONDS}s synthetic WAV; this verifies "
    "progressive HTML-media, Range and CORS only, not an endless radio stream"
)

# Exact file paths only. No directory or prefix allowlisting.
STATIC_ALLOWLIST = {
    "/scripts/direct-pilot/player.js": "text/javascript; charset=utf-8",
    "/scripts/direct-pilot/channels.js": "text/javascript; charset=utf-8",
    "/scripts/direct-pilot/video-channels.js": "text/javascript; charset=utf-8",
    "/scripts/direct-pilot/audio-channels.js": "text/javascript; charset=utf-8",
    "/scripts/direct-pilot/vod-prefetch.js": "text/javascript; charset=utf-8",
    "/scripts/media-lab/playback-v2-lab.js": "text/javascript; charset=utf-8",
    "/node_modules/hls.js/dist/hls.min.js": "text/javascript; charset=utf-8",
    "/public/assets/audio-session.js": "text/javascript; charset=utf-8",
    "/public/assets/music-preferences.js": "text/javascript; charset=utf-8",
    "/public/assets/vod-library.js": "text/javascript; charset=utf-8",
}

STATIC_IMPORT_PATTERNS = (
    re.compile(r"""(?m)^\s*(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]"""),
    re.compile(r"""(?m)^\s*import\s*['"]([^'"]+)['"]"""),
    re.compile(r"""\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)"""),
)

HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}

RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")

PILOT_HTML = b"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="data:,">
  <title>MyTV Direct Pilot QA</title>
  <style>
    body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; background: #111; color: #eee; }
    video { width: min(640px, 100%); background: #000; }
    #pilot-status { white-space: pre-wrap; color: #aaa; }
  </style>
</head>
<body>
  <h1>MyTV Direct Pilot QA</h1>
  <video id="pilot-media" playsinline controls preload="auto"></video>
  <pre id="pilot-status">loading</pre>
  <script src="/node_modules/hls.js/dist/hls.min.js"></script>
  <script src="/pilot-config.js"></script>
  <script type="module" src="/pilot-app.js"></script>
</body>
</html>
"""

PILOT_APP_JS = r"""const cfg = window.__PILOT__ || {};
const state = {
  status: 'starting',
  error: null,
  events: [],
  playingCount: 0,
  startedAt: performance.now(),
};

function safeError(error) {
  return {
    name: (error && error.name) ? String(error.name) : 'Error',
    code: (error && typeof error.code === 'string') ? error.code : null,
    mediaErrorCode: (error && typeof error.code === 'number') ? error.code : null,
  };
}

function record(type) {
  const element = document.getElementById('pilot-media');
  state.events.push({
    type,
    atMs: Math.round(performance.now() - state.startedAt),
    readyState: element ? element.readyState : 0,
    mediaError: element && element.error ? element.error.code : null,
  });
  if (state.events.length > 96) state.events.shift();
  if (type === 'playing') state.playingCount += 1;
}

function snapshot() {
  const element = document.getElementById('pilot-media');
  const currentSrc = element && element.currentSrc ? element.currentSrc : '';
  let sourceKind = 'none';
  if (currentSrc.startsWith('blob:')) sourceKind = 'blob';
  else if (currentSrc.startsWith(cfg.mediaOrigin + '/tone.wav')) sourceKind = 'audio';
  else if (currentSrc.startsWith(cfg.mediaOrigin + '/master.m3u8')) sourceKind = 'video';
  else if (currentSrc) sourceKind = 'other';
  return {
    hasSource: Boolean(currentSrc),
    sourceKind,
    paused: element ? element.paused : true,
    ended: element ? element.ended : false,
    readyState: element ? element.readyState : 0,
    networkState: element ? element.networkState : 0,
    currentTime: element && Number.isFinite(element.currentTime) ? Number(element.currentTime.toFixed(3)) : 0,
    duration: element && Number.isFinite(element.duration) ? Number(element.duration.toFixed(3)) : null,
    mediaError: element && element.error ? element.error.code : null,
    playingCount: state.playingCount,
    eventsTail: state.events.slice(-8).map((event) => ({ type: event.type, readyState: event.readyState, mediaError: event.mediaError })),
  };
}

window.__pilot = state;
state.snapshot = snapshot;

function loadClassicScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('script_load_failed'));
    document.head.appendChild(script);
  });
}

async function resolveFactory() {
  if (cfg.playerMode === 'classic') {
    if (typeof window.createPilotPlayer !== 'function') {
      await loadClassicScript('/scripts/direct-pilot/player.js');
    }
    if (typeof window.createPilotPlayer !== 'function') throw new Error('createPilotPlayer_missing');
    return window.createPilotPlayer;
  }
  const mod = await import('/scripts/direct-pilot/player.js');
  if (typeof mod.createPilotPlayer === 'function') return mod.createPilotPlayer;
  if (typeof window.createPilotPlayer === 'function') return window.createPilotPlayer;
  throw new Error('createPilotPlayer_missing');
}

(async () => {
  const statusNode = document.getElementById('pilot-status');
  const element = document.getElementById('pilot-media');
  try {
    if (!element) throw new Error('media_element_missing');
    for (const type of [
      'loadstart', 'loadedmetadata', 'canplay', 'playing', 'waiting', 'pause',
      'ended', 'error', 'seeking', 'seeked', 'stalled',
    ]) {
      element.addEventListener(type, () => record(type));
    }
    if (!window.Hls) throw new Error('hls_js_missing');
    if (!cfg.mediaOrigin || !cfg.csrf) throw new Error('pilot_config_missing');
    const factory = await resolveFactory();
    const player = await factory({
      element,
      csrf: cfg.csrf,
      mediaOrigin: cfg.mediaOrigin,
      Hls: window.Hls,
    });
    for (const method of ['play', 'stop', 'seek']) {
      if (!player || typeof player[method] !== 'function') {
        throw new Error('player_api_missing_' + method);
      }
    }
    state.play = async (itemId) => {
      const before = state.playingCount;
      const started = performance.now();
      try {
        await player.play(itemId);
        return {
          ok: true,
          phase: 'resolved',
          elapsedMs: Math.round(performance.now() - started),
          playingEvents: state.playingCount - before,
          snapshot: snapshot(),
        };
      } catch (error) {
        return {
          ok: false,
          phase: 'rejected',
          elapsedMs: Math.round(performance.now() - started),
          playingEvents: state.playingCount - before,
          error: safeError(error),
          snapshot: snapshot(),
        };
      }
    };
    state.seek = async (seconds) => {
      const started = performance.now();
      try {
        await player.seek(Number(seconds));
        return { ok: true, elapsedMs: Math.round(performance.now() - started), snapshot: snapshot() };
      } catch (error) {
        return { ok: false, error: safeError(error), snapshot: snapshot() };
      }
    };
    state.stop = async () => {
      try {
        await player.stop();
        return { ok: true, snapshot: snapshot() };
      } catch (error) {
        return { ok: false, error: safeError(error), snapshot: snapshot() };
      }
    };
    state.status = 'ready';
    if (statusNode) statusNode.textContent = 'ready';
  } catch (error) {
    state.error = safeError(error);
    state.status = 'error';
    if (statusNode) statusNode.textContent = 'error: ' + state.error.name;
  }
})();
"""


def _safe_path(raw_path: str) -> str:
    """Return a log-safe pathname: no query, fragment, or control characters."""
    path = urllib.parse.urlsplit(raw_path).path or "/"
    path = re.sub(r"[\x00-\x1f\x7f]", "", path)
    return path[:200]


def _origin_kind(origin: str | None, site_origin: str) -> str:
    if not origin:
        return "missing"
    return "site" if origin == site_origin else "other"


def _range_kind(range_header: str | None) -> str | None:
    if not range_header:
        return None
    match = RANGE_RE.match(range_header.strip())
    if not match:
        return "invalid"
    start_s, end_s = match.groups()
    if not start_s and not end_s:
        return "invalid"
    if not start_s:
        return "suffix"
    if not end_s:
        return "open"
    return "bounded"


def _parse_range(range_header: str, size: int) -> tuple[int, int] | None:
    """Parse one RFC 7233 byte range. Return inclusive (start, end) or None for 416."""
    match = RANGE_RE.match(range_header.strip())
    if not match or size <= 0:
        return None
    start_s, end_s = match.groups()
    if not start_s and not end_s:
        return None
    try:
        if not start_s:
            suffix = int(end_s)
            if suffix <= 0:
                return None
            start = max(0, size - suffix)
            end = size - 1
        else:
            start = int(start_s)
            if start >= size:
                return None
            if not end_s:
                end = size - 1
            else:
                end = int(end_s)
                if end < start:
                    return None
                end = min(end, size - 1)
    except ValueError:
        return None
    return start, end


@dataclass
class RequestEvent:
    service: str
    method: str
    path: str
    route: str
    status: int
    request_bytes: int
    response_bytes: int
    has_cookie: bool
    has_authorization: bool
    origin_kind: str
    cors_origin_kind: str
    range_kind: str | None = None
    forwarded_origin_preserved: bool | None = None
    forwarded_host_preserved: bool | None = None
    injected_pilot_origin: bool | None = None
    has_csrf: bool | None = None
    error: str | None = None
    item_id: str | None = None


class Ledger:
    """Thread-safe, sanitized per-service request ledger."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._events: list[RequestEvent] = []

    def append(self, event: RequestEvent) -> None:
        with self._lock:
            self._events.append(event)

    def reset(self) -> None:
        with self._lock:
            self._events.clear()

    def snapshot(self, service: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            events = list(self._events)
        if service is not None:
            events = [event for event in events if event.service == service]
        return [asdict(event) for event in events]


def static_dependency_report(repo_root: Path) -> dict[str, Any]:
    """Read-only scan of imports in static files exposed by SiteHandler."""
    entries: list[dict[str, Any]] = []
    issues: list[dict[str, Any]] = []
    for path in sorted(STATIC_ALLOWLIST):
        if not path.endswith(".js"):
            continue
        source_path = repo_root / path.lstrip("/")
        if not source_path.is_file():
            entries.append({"path": path, "exists": False, "imports": []})
            continue
        try:
            source = source_path.read_text(encoding="utf-8")
        except OSError:
            entries.append({"path": path, "exists": True, "imports": []})
            issues.append({"source": path, "specifier": "", "reason": "unreadable"})
            continue
        specifiers: list[str] = []
        for pattern in STATIC_IMPORT_PATTERNS:
            for specifier in pattern.findall(source):
                if specifier not in specifiers:
                    specifiers.append(specifier)
        imports: list[dict[str, Any]] = []
        for specifier in specifiers:
            if specifier.startswith(("./", "../")):
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier))
                allowed = resolved in STATIC_ALLOWLIST
                exists = (repo_root / resolved.lstrip("/")).is_file()
            elif specifier.startswith("/"):
                resolved = specifier
                allowed = resolved in STATIC_ALLOWLIST
                exists = (repo_root / resolved.lstrip("/")).is_file()
            else:
                resolved, allowed, exists = "", False, False
            imports.append({"specifier": specifier, "resolved": resolved, "allowlisted": allowed, "exists": exists})
            if not allowed:
                issues.append({"source": path, "specifier": specifier, "resolved": resolved, "reason": "not_allowlisted"})
        entries.append({"path": path, "exists": True, "imports": imports})
    return {"ok": not issues, "entries": entries, "issues": issues}


def summarize_events(events: list[dict[str, Any]]) -> dict[str, Any]:
    methods: dict[str, int] = {}
    statuses: dict[str, int] = {}
    routes: dict[str, int] = {}
    for event in events:
        method = str(event.get("method", ""))
        status = str(event.get("status", ""))
        route = str(event.get("route", ""))
        methods[method] = methods.get(method, 0) + 1
        statuses[status] = statuses.get(status, 0) + 1
        routes[route] = routes.get(route, 0) + 1
    return {
        "requests": len(events),
        "bytes_out": sum(int(event.get("response_bytes", 0)) for event in events),
        "request_bytes": sum(int(event.get("request_bytes", 0)) for event in events),
        "methods": dict(sorted(methods.items())),
        "statuses": dict(sorted(statuses.items())),
        "routes": dict(sorted(routes.items())),
        "range_requests": sum(1 for event in events if event.get("range_kind") is not None),
        "status_206": sum(1 for event in events if int(event.get("status", 0)) == 206),
        "status_416": sum(1 for event in events if int(event.get("status", 0)) == 416),
        "requests_with_cookie": sum(1 for event in events if event.get("has_cookie")),
        "requests_with_authorization": sum(1 for event in events if event.get("has_authorization")),
        "cors_site_responses": sum(1 for event in events if event.get("cors_origin_kind") == "site"),
        "cors_missing_for_site_origin": sum(
            1
            for event in events
            if event.get("origin_kind") == "site" and event.get("cors_origin_kind") != "site"
        ),
        "non_site_origin_requests": sum(
            1 for event in events if event.get("origin_kind") not in (None, "", "site")
        ),
        "api_forwards": sum(
            1
            for event in events
            if event.get("route") == "api"
        ),
    }


class PilotCluster:
    """Owns the three TLS loopback origins, synthetic media, and Node discovery."""

    def __init__(self, repo_root: Path, *, keep_temp: bool = False) -> None:
        self.repo_root = Path(repo_root).resolve()
        self.keep_temp = keep_temp
        self.temp_dir = Path(tempfile.mkdtemp(prefix="mytv-direct-pilot-"))
        self.cert_path = self.temp_dir / "cert.pem"
        self.key_path = self.temp_dir / "key.pem"
        self.media_root = self.temp_dir / "media"
        self.ledger = Ledger()
        self._redirect_lock = threading.Lock()
        self._redirects: dict[str, str] = {}
        self.site_origin = ""
        self.media_origin = ""
        self.trap_origin = ""
        self.site_csrf = ""
        self.node_port = 0
        self.node_ready = False
        self._servers: list[PilotHTTPServer] = []
        self._threads: list[threading.Thread] = []
        self._started = False
        self._stopped = False
        self._media_created_at = 0.0
        self._hls_segments: dict[str, list[str]] = {}

    # ---- lifecycle -----------------------------------------------------
    def prepare(self) -> "PilotCluster":
        self._make_certificate()
        ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_context.minimum_version = ssl.TLSVersion.TLSv1_2
        ssl_context.load_cert_chain(certfile=str(self.cert_path), keyfile=str(self.key_path))

        self.media_server = PilotHTTPServer(("127.0.0.1", 0), MediaHandler, self, "media", ssl_context)
        self.site_server = PilotHTTPServer(("127.0.0.1", 0), SiteHandler, self, "site", ssl_context)
        self.trap_server = PilotHTTPServer(("127.0.0.1", 0), TrapHandler, self, "trap", ssl_context)
        self._servers = [self.site_server, self.media_server, self.trap_server]

        self.site_origin = f"https://127.0.0.1:{self.site_server.server_port}"
        self.media_origin = f"https://127.0.0.1:{self.media_server.server_port}"
        self.trap_origin = f"https://127.0.0.1:{self.trap_server.server_port}"
        if len({self.site_origin, self.media_origin, self.trap_origin}) != 3:
            raise RuntimeError("three distinct loopback origins were not allocated")
        self._generate_media()
        return self

    def start(self) -> "PilotCluster":
        if self._started:
            return self
        for server in self._servers:
            thread = threading.Thread(
                target=server.serve_forever,
                kwargs={"poll_interval": 0.05},
                name=f"pilot-{server.role}",
                daemon=True,
            )
            thread.start()
            self._threads.append(thread)
        self._started = True
        return self

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        self.clear_redirects()
        for server in self._servers:
            if self._started:
                try:
                    server.shutdown()
                except Exception:
                    pass
            try:
                server.server_close()
            except Exception:
                pass
        for thread in self._threads:
            thread.join(timeout=2)
        if not self.keep_temp:
            shutil.rmtree(self.temp_dir, ignore_errors=True)

    def __enter__(self) -> "PilotCluster":
        return self.prepare().start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()

    def configure_node(self, port: int, csrf: str) -> None:
        self.node_port = int(port)
        self.site_csrf = str(csrf)
        self.node_ready = True

    # ---- origins and headers ------------------------------------------
    @property
    def site_host(self) -> str:
        return f"127.0.0.1:{self.site_server.server_port}"

    def site_csp(self) -> str:
        # media-src intentionally excludes 'self' and the trap origin. blob: is
        # required only so MSE can attach its local MediaSource object URL.
        return (
            "default-src 'none'; "
            "script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; "
            f"media-src {self.media_origin} blob:; "
            f"connect-src 'self' {self.media_origin}; "
            "img-src 'self' data:; "
            "worker-src 'self' blob:; "
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        )

    # ---- synthetic media ----------------------------------------------
    def _make_certificate(self) -> None:
        openssl = shutil.which("openssl")
        if not openssl:
            raise RuntimeError("openssl is required for temporary loopback certificates")
        cmd = [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-sha256",
            "-days",
            "1",
            "-nodes",
            "-keyout",
            str(self.key_path),
            "-out",
            str(self.cert_path),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1,DNS:localhost",
        ]
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
        if result.returncode != 0:
            raise RuntimeError("failed to create temporary loopback certificate")

    def _run_ffmpeg(self, args: list[str]) -> None:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg:
            raise RuntimeError("ffmpeg is required to synthesize pilot media")
        cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", *args]
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=False)
        if result.returncode != 0:
            tail = (result.stderr or "").strip().splitlines()[-3:]
            raise RuntimeError("ffmpeg synthesis failed: " + " | ".join(tail))

    def _generate_media(self) -> None:
        if self.media_root.exists():
            shutil.rmtree(self.media_root)
        (self.media_root / "keys").mkdir(parents=True)
        (self.media_root / "hls").mkdir(parents=True)

        audio_path = self.media_root / AUDIO_PATH.lstrip("/")
        self._run_ffmpeg(
            [
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency=440:sample_rate=48000:duration={AUDIO_DURATION_SECONDS}",
                "-c:a",
                "pcm_s16le",
                "-ar",
                "48000",
                "-ac",
                "1",
                str(audio_path),
            ]
        )
        if audio_path.stat().st_size < 100_000 or not audio_path.read_bytes()[:4] == b"RIFF":
            raise RuntimeError("synthetic WAV fixture was not generated correctly")

        key_bytes = secrets.token_bytes(16)
        key_path = self.media_root / "keys" / "pilot.key"
        key_path.write_bytes(key_bytes)
        key_uri = self.media_origin + HLS_KEY_ROUTE
        key_info_path = self.temp_dir / "hls-key-info.txt"
        key_info_path.write_text(
            f"{key_uri}\n{key_path}\n{HLS_IV_HEX}\n",
            encoding="utf-8",
        )
        os.chmod(key_info_path, 0o600)

        for name, width, height, _, _ in HLS_VARIANTS:
            variant_dir = self.media_root / "hls" / name
            variant_dir.mkdir(parents=True, exist_ok=True)
            self._run_ffmpeg(
                [
                    "-f",
                    "lavfi",
                    "-i",
                    f"testsrc2=size={width}x{height}:rate=24:duration={HLS_DURATION_SECONDS}",
                    "-f",
                    "lavfi",
                    "-i",
                    f"sine=frequency=660:sample_rate=48000:duration={HLS_DURATION_SECONDS}",
                    "-c:v",
                    "libx264",
                    "-profile:v",
                    "baseline",
                    "-level",
                    "3.0",
                    "-pix_fmt",
                    "yuv420p",
                    "-preset",
                    "ultrafast",
                    "-g",
                    "24",
                    "-keyint_min",
                    "24",
                    "-sc_threshold",
                    "0",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "64k",
                    "-ar",
                    "48000",
                    "-ac",
                    "2",
                    "-shortest",
                    "-hls_time",
                    str(HLS_SEGMENT_SECONDS),
                    "-hls_playlist_type",
                    "vod",
                    "-hls_flags",
                    "independent_segments",
                    "-hls_key_info_file",
                    str(key_info_path),
                    "-hls_segment_filename",
                    str(variant_dir / "seg_%03d.ts"),
                    str(variant_dir / "index.m3u8"),
                ]
            )
            playlist = (variant_dir / "index.m3u8").read_text(encoding="utf-8")
            if "METHOD=AES-128" not in playlist or key_uri not in playlist:
                raise RuntimeError(f"AES-128 encryption missing from synthetic HLS variant {name}")

        key_info_path.unlink(missing_ok=True)

        master_lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
        for name, width, height, bandwidth, average_bandwidth in HLS_VARIANTS:
            master_lines.extend(
                [
                    (
                        f"#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},"
                        f"AVERAGE-BANDWIDTH={average_bandwidth},"
                        f"RESOLUTION={width}x{height},"
                        'CODECS="avc1.42c01e,mp4a.40.2"'
                    ),
                    f"/hls/{name}/index.m3u8",
                ]
            )
        (self.media_root / "master.m3u8").write_text("\n".join(master_lines) + "\n", encoding="utf-8")
        self._hls_segments = {}
        for name, _, _, _, _ in HLS_VARIANTS:
            names = sorted(p.name for p in (self.media_root / "hls" / name).glob("seg_*.ts"))
            if not names:
                raise RuntimeError(f"synthetic HLS segments missing for variant {name}")
            self._hls_segments[name] = names
        self._media_created_at = time.monotonic()

    def live_master_playlist(self, item_id: str) -> str:
        if item_id not in {"live-1", "live-2"}:
            raise ValueError("unknown live channel")
        lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
        for name, width, height, bandwidth, average_bandwidth in HLS_VARIANTS:
            lines.extend(
                [
                    (
                        f"#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},"
                        f"AVERAGE-BANDWIDTH={average_bandwidth},"
                        f"RESOLUTION={width}x{height},"
                        'CODECS="avc1.42c01e,mp4a.40.2"'
                    ),
                    f"/hls/{name}/{item_id}.m3u8",
                ]
            )
        return "\n".join(lines) + "\n"

    def live_playlist(self, item_id: str, variant: str, *, at_seconds: float | None = None) -> str:
        """Return a sliding live playlist that reuses the encrypted VOD segments."""
        if item_id not in {"live-1", "live-2"} or variant not in self._hls_segments:
            raise ValueError("unknown live channel or variant")
        segments = self._hls_segments[variant]
        window = min(LIVE_HLS_WINDOW_SEGMENTS, len(segments))
        if at_seconds is None:
            at_seconds = max(0.0, time.monotonic() - self._media_created_at)
        first_seq = max(0, len(segments) - window) + int(at_seconds // HLS_SEGMENT_SECONDS)
        key_uri = self.media_origin + HLS_KEY_ROUTE
        lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:6",
            f"#EXT-X-TARGETDURATION:{HLS_SEGMENT_SECONDS}",
            f"#EXT-X-MEDIA-SEQUENCE:{first_seq}",
            "#EXT-X-INDEPENDENT-SEGMENTS",
            f'#EXT-X-KEY:METHOD=AES-128,URI="{key_uri}",IV=0x{HLS_IV_HEX}',
        ]
        for slot in range(window):
            seq = first_seq + slot
            index = seq % len(segments)
            if index == 0 and seq > 0:
                lines.append("#EXT-X-DISCONTINUITY")
            lines.extend([f"#EXTINF:{HLS_SEGMENT_SECONDS}.000000,", segments[index]])
        return "\n".join(lines) + "\n"

    # ---- controlled redirect mode (QA only, never browser-controlled) --
    def set_redirect(self, path: str, location: str | None) -> None:
        with self._redirect_lock:
            if location is None:
                self._redirects.pop(path, None)
            else:
                self._redirects[path] = location

    def clear_redirects(self) -> None:
        with self._redirect_lock:
            self._redirects.clear()

    def redirect_for(self, path: str) -> str | None:
        with self._redirect_lock:
            return self._redirects.get(path)

    # ---- evidence helpers ---------------------------------------------
    def reset_ledgers(self) -> None:
        self.ledger.reset()

    def ledger_snapshot(self, service: str | None = None) -> list[dict[str, Any]]:
        return self.ledger.snapshot(service)

    def ledger_summary(self, service: str | None = None) -> dict[str, Any]:
        return summarize_events(self.ledger.snapshot(service))


class PilotHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr: tuple[str, int], handler: type[http.server.BaseHTTPRequestHandler], cluster: PilotCluster, role: str, ssl_context: ssl.SSLContext):
        self.cluster = cluster
        self.role = role
        self.ssl_context = ssl_context
        super().__init__(addr, handler)

    def get_request(self) -> tuple[socket.socket, Any]:
        sock, addr = self.socket.accept()
        sock.settimeout(15)
        tls_sock = self.ssl_context.wrap_socket(sock, server_side=True, do_handshake_on_connect=False)
        return tls_sock, addr

    def handle_error(self, request: Any, client_address: Any) -> None:
        error = sys.exc_info()[1]
        if isinstance(error, (ssl.SSLError, ConnectionError, TimeoutError, OSError)):
            return
        super().handle_error(request, client_address)


class BasePilotHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    @property
    def cluster(self) -> PilotCluster:
        return self.server.cluster  # type: ignore[attr-defined]

    @property
    def role(self) -> str:
        return self.server.role  # type: ignore[attr-defined]

    def _incoming_meta(self) -> tuple[bool, bool, str]:
        has_cookie = any(name.lower() == "cookie" for name in self.headers.keys())
        has_authorization = any(name.lower() == "authorization" for name in self.headers.keys())
        origin_kind = _origin_kind(self.headers.get("Origin"), self.cluster.site_origin)
        return has_cookie, has_authorization, origin_kind

    def _record(
        self,
        *,
        method: str,
        path: str,
        route: str,
        status: int,
        request_bytes: int,
        response_bytes: int,
        cors_origin_kind: str = "none",
        range_kind: str | None = None,
        forwarded_origin_preserved: bool | None = None,
        forwarded_host_preserved: bool | None = None,
        injected_pilot_origin: bool | None = None,
        has_csrf: bool | None = None,
        error: str | None = None,
        item_id: str | None = None,
    ) -> None:
        has_cookie, has_authorization, origin_kind = self._incoming_meta()
        self.cluster.ledger.append(
            RequestEvent(
                service=self.role,
                method=method,
                path=_safe_path(path),
                route=route,
                status=int(status),
                request_bytes=int(request_bytes),
                response_bytes=int(response_bytes),
                has_cookie=has_cookie,
                has_authorization=has_authorization,
                origin_kind=origin_kind,
                cors_origin_kind=cors_origin_kind,
                range_kind=range_kind,
                forwarded_origin_preserved=forwarded_origin_preserved,
                forwarded_host_preserved=forwarded_host_preserved,
                injected_pilot_origin=injected_pilot_origin,
                has_csrf=has_csrf,
                error=error,
                item_id=item_id,
            )
        )

    def _write(
        self,
        method: str,
        status: int,
        headers: list[tuple[str, str]],
        body: bytes,
        *,
        reason: str | None = None,
    ) -> int:
        self.send_response(status, reason)
        seen: set[str] = set()
        for name, value in headers:
            lname = name.lower()
            if lname in HOP_BY_HOP_HEADERS or lname in {"content-length", "server", "date"}:
                continue
            seen.add(lname)
            self.send_header(name, value)
        if "content-length" not in seen:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if method == "HEAD" or not body:
            return 0
        try:
            self.wfile.write(body)
            self.wfile.flush()
            return len(body)
        except (BrokenPipeError, ConnectionResetError):
            return 0


class SiteHandler(BasePilotHandler):
    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("HEAD")

    def do_OPTIONS(self) -> None:
        self._handle("OPTIONS")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_PUT(self) -> None:
        self._handle("PUT")

    def do_DELETE(self) -> None:
        self._handle("DELETE")

    def _handle(self, method: str) -> None:
        path = _safe_path(self.path)
        body = b""
        if method in {"POST", "PUT", "PATCH"}:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = -1
            if length < 0 or length > MAX_API_BODY:
                self._send_site(method, path, 413, "application/json", b'{"error":"payload_too_large"}', "bad_request", len(body))
                return
            body = self.rfile.read(length) if length else b""

        if path == "/__pilot_counts" or path == "/api/__pilot_counts" or path.endswith("/__pilot_counts"):
            self._send_site(
                method,
                path,
                404,
                "application/json",
                b'{"error":"not_found"}',
                "counts_endpoint_blocked",
                len(body),
            )
            return

        if path == "/api" or path.startswith("/api/"):
            self._proxy_api(method, path, body)
            return

        if path in {"/", "/index.html"}:
            headers = [
                ("Content-Security-Policy", self.cluster.site_csp()),
                ("Referrer-Policy", "no-referrer"),
                ("X-Content-Type-Options", "nosniff"),
                ("Cache-Control", "no-store"),
            ]
            self._send_site(method, path, 200, "text/html; charset=utf-8", PILOT_HTML, "page", len(body), headers)
            return

        if path == "/pilot-config.js":
            player_path = self.cluster.repo_root / "scripts/direct-pilot/player.js"
            try:
                source = player_path.read_text(encoding="utf-8")
                is_module = bool(
                    re.search(r"(^|\n)\s*(?:export|import)\s+", source)
                )
                mode = "module" if is_module else "classic"
            except OSError:
                mode = "module"
            cfg = json.dumps(
                {
                    "csrf": self.cluster.site_csrf,
                    "mediaOrigin": self.cluster.media_origin,
                    "playerMode": mode,
                },
                ensure_ascii=True,
                separators=(",", ":"),
            ).replace("</", "<\\/")
            payload = f"window.__PILOT__ = {cfg};\n".encode("utf-8")
            self._send_site(method, path, 200, "text/javascript; charset=utf-8", payload, "config", len(body))
            return

        if path == "/pilot-app.js":
            self._send_site(
                method,
                path,
                200,
                "text/javascript; charset=utf-8",
                PILOT_APP_JS.encode("utf-8"),
                "app_script",
                len(body),
            )
            return

        if path in STATIC_ALLOWLIST:
            source_path = self.cluster.repo_root / path.lstrip("/")
            if not source_path.is_file():
                self._send_site(method, path, 404, "application/json", b'{"error":"not_found"}', "static_missing", len(body))
                return
            payload = source_path.read_bytes()
            self._send_site(method, path, 200, STATIC_ALLOWLIST[path], payload, "static", len(body))
            return

        if path == "/p" or path.startswith("/p/"):
            self._send_site(
                method,
                path,
                410,
                "application/json",
                b'{"error":"proxy_not_available"}',
                "proxy_trap",
                len(body),
            )
            return

        self._send_site(method, path, 404, "application/json", b'{"error":"not_found"}', "not_found", len(body))

    def _send_site(
        self,
        method: str,
        path: str,
        status: int,
        content_type: str,
        payload: bytes,
        route: str,
        request_bytes: int,
        extra_headers: list[tuple[str, str]] | None = None,
    ) -> None:
        headers = [
            ("Content-Type", content_type),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "no-referrer"),
        ]
        if extra_headers:
            headers = [item for item in extra_headers] + [
                item for item in headers if item[0].lower() not in {name.lower() for name, _ in extra_headers}
            ]
        bytes_written = self._write(method, status, headers, payload)
        self._record(
            method=method,
            path=path,
            route=route,
            status=status,
            request_bytes=request_bytes,
            response_bytes=bytes_written,
        )

    def _proxy_api(self, method: str, path: str, body: bytes) -> None:
        cluster = self.cluster
        host_header = self.headers.get("Host") or cluster.site_host
        incoming_origin = self.headers.get("Origin")
        has_csrf = any(
            "csrf" in name.lower() for name in self.headers.keys()
        )
        if not cluster.node_ready or not cluster.node_port:
            payload = b'{"error":"pilot_node_unavailable"}'
            self._send_site(method, path, 503, "application/json", payload, "api", len(body))
            return
        conn = http.client.HTTPConnection("127.0.0.1", cluster.node_port, timeout=12)
        try:
            conn.putrequest(method, self.path, skip_host=True, skip_accept_encoding=True)
            forwarded_origin = incoming_origin or ""
            conn.putheader("Host", host_header)
            for name, value in self.headers.items():
                lower = name.lower()
                if lower in HOP_BY_HOP_HEADERS or lower in {"host", "x-pilot-origin", "content-length"}:
                    continue
                conn.putheader(name, value)
            conn.putheader("x-pilot-origin", cluster.site_origin)
            conn.putheader("Content-Length", str(len(body)))
            conn.endheaders(body if body else None)
            response = conn.getresponse()
            response_body = b"" if method == "HEAD" else response.read()
            response_headers: list[tuple[str, str]] = []
            for name, value in response.getheaders():
                lower = name.lower()
                if lower in HOP_BY_HOP_HEADERS or lower == "content-length":
                    continue
                response_headers.append((name, value))
            response_headers.append(("Content-Length", str(len(response_body))))
            bytes_written = self._write(method, response.status, response_headers, response_body, reason=response.reason)
            self._record(
                method=method,
                path=path,
                route="api",
                status=response.status,
                request_bytes=len(body),
                response_bytes=bytes_written,
                cors_origin_kind="none",
                forwarded_origin_preserved=(forwarded_origin == (incoming_origin or "")),
                forwarded_host_preserved=True,
                injected_pilot_origin=True,
                has_csrf=has_csrf,
            )
        except Exception:
            payload = b'{"error":"pilot_api_upstream_error"}'
            bytes_written = self._write(method, 502, [("Content-Type", "application/json"), ("Cache-Control", "no-store")], payload)
            self._record(
                method=method,
                path=path,
                route="api",
                status=502,
                request_bytes=len(body),
                response_bytes=bytes_written,
                forwarded_origin_preserved=False,
                forwarded_host_preserved=False,
                injected_pilot_origin=False,
                has_csrf=has_csrf,
                error="upstream_error",
            )
        finally:
            conn.close()


class MediaHandler(BasePilotHandler):
    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("HEAD")

    def do_OPTIONS(self) -> None:
        self._handle("OPTIONS")

    def _cors_headers(self, origin: str) -> list[tuple[str, str]]:
        return [
            ("Access-Control-Allow-Origin", origin),
            ("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type"),
            ("Vary", "Origin"),
        ]

    def _finish(
        self,
        method: str,
        path: str,
        route: str,
        status: int,
        headers: list[tuple[str, str]],
        body: bytes,
        *,
        cors_kind: str,
        range_kind: str | None = None,
        item_id: str | None = None,
    ) -> None:
        bytes_written = self._write(method, status, headers, body)
        self._record(
            method=method,
            path=path,
            route=route,
            status=status,
            request_bytes=0,
            response_bytes=bytes_written,
            cors_origin_kind=cors_kind,
            range_kind=range_kind,
            item_id=item_id,
        )

    def _handle(self, method: str) -> None:
        cluster = self.cluster
        path = _safe_path(self.path)
        origin = self.headers.get("Origin")
        origin_kind = _origin_kind(origin, cluster.site_origin)
        range_header = self.headers.get("Range")
        range_kind = _range_kind(range_header) if range_header else None
        alias = CHANNEL_MEDIA_BY_PATH.get(path)
        live_match = LIVE_VARIANT_RE.match(path)
        ledger_item_id = alias[0] if alias else (live_match.group(2) if live_match else None)

        if method == "OPTIONS":
            requested_method = (self.headers.get("Access-Control-Request-Method") or "").upper()
            requested_headers = {
                item.strip().lower()
                for item in (self.headers.get("Access-Control-Request-Headers") or "").split(",")
                if item.strip()
            }
            if origin != cluster.site_origin or requested_method not in {"", "GET", "HEAD"} or any(
                header != "range" for header in requested_headers
            ):
                headers = [("Content-Type", "application/json"), ("Cache-Control", "no-store")]
                self._finish(method, path, "preflight", 403, headers, b'{"error":"cors_rejected"}', cors_kind="none", item_id=ledger_item_id)
                return
            headers = [
                ("Access-Control-Allow-Origin", cluster.site_origin),
                ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
                ("Access-Control-Allow-Headers", "Range"),
                ("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type"),
                ("Access-Control-Max-Age", "600"),
                ("Vary", "Origin"),
                ("Cache-Control", "no-store"),
                ("Content-Length", "0"),
            ]
            self._finish(method, path, "preflight", 204, headers, b"", cors_kind="site", item_id=ledger_item_id)
            return

        # Anonymous CORS is required for every media artifact. The site cookie
        # is Path=/api/, so media routes must never receive Cookie or Authorization.
        if origin != cluster.site_origin:
            headers = [("Content-Type", "application/json"), ("Cache-Control", "no-store")]
            self._finish(method, path, "media_origin_rejected", 403, headers, b'{"error":"origin_not_allowed"}', cors_kind="none", item_id=ledger_item_id)
            return

        redirect = cluster.redirect_for(path)
        if redirect is not None:
            headers = [
                ("Location", redirect),
                *self._cors_headers(origin),
                ("Cache-Control", "no-store"),
                ("Content-Type", "text/plain; charset=utf-8"),
            ]
            self._finish(method, path, "media_redirect", 302, headers, b"redirect", cors_kind="site", range_kind=range_kind, item_id=ledger_item_id)
            return

        media_root = cluster.media_root.resolve()
        route = "media_not_found"
        content_type = "application/octet-stream"
        source_path: Path | None = None
        body_override: bytes | None = None
        if alias is not None:
            item_id, family = alias
            if family == "live":
                body_override = cluster.live_master_playlist(item_id).encode("utf-8")
                route, content_type = "media_live", "application/vnd.apple.mpegurl"
            elif family == "vod":
                source_path = media_root / "master.m3u8"
                route, content_type = "media_vod", "application/vnd.apple.mpegurl"
            else:
                # Radio intentionally reuses the finite synthetic WAV as well.
                source_path = media_root / "tone.wav"
                route = "media_music" if family == "music" else "media_radio"
                content_type = "audio/wav"
        elif live_match is not None:
            variant, item_id = live_match.groups()
            body_override = cluster.live_playlist(item_id, variant).encode("utf-8")
            route, content_type = "media_live_variant", "application/vnd.apple.mpegurl"
        elif path == AUDIO_PATH:
            source_path = media_root / "tone.wav"
            route = "media_audio"
            content_type = "audio/wav"
        elif path == HLS_MASTER_PATH:
            source_path = media_root / "master.m3u8"
            route = "media_master"
            content_type = "application/vnd.apple.mpegurl"
        elif path == HLS_KEY_ROUTE:
            source_path = media_root / "keys" / "pilot.key"
            route = "media_key"
            content_type = "application/octet-stream"
        elif path.startswith("/hls/") and (path.endswith(".m3u8") or path.endswith(".ts")):
            candidate = (media_root / path.lstrip("/")).resolve()
            try:
                candidate.relative_to(media_root)
            except ValueError:
                candidate = None
            if candidate is not None and candidate.is_file():
                source_path = candidate
                if path.endswith(".m3u8"):
                    route = "media_variant"
                    content_type = "application/vnd.apple.mpegurl"
                else:
                    route = "media_segment"
                    content_type = "video/mp2t"

        if body_override is None and (source_path is None or not source_path.is_file()):
            headers = [
                ("Content-Type", "application/json"),
                *self._cors_headers(origin),
                ("Cache-Control", "no-store"),
            ]
            self._finish(method, path, "media_not_found", 404, headers, b'{"error":"not_found"}', cors_kind="site", range_kind=range_kind, item_id=ledger_item_id)
            return

        data = body_override if body_override is not None else source_path.read_bytes()
        size = len(data)
        base_headers = [
            ("Content-Type", content_type),
            ("Accept-Ranges", "bytes"),
            *self._cors_headers(origin),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
        ]

        if range_header:
            parsed = _parse_range(range_header, size)
            if parsed is None:
                headers = [
                    ("Content-Range", f"bytes */{size}"),
                    *base_headers,
                    ("Content-Length", "0"),
                ]
                self._finish(method, path, route, 416, headers, b"", cors_kind="site", range_kind=range_kind, item_id=ledger_item_id)
                return
            start, end = parsed
            partial = data[start : end + 1]
            headers = [
                ("Content-Range", f"bytes {start}-{end}/{size}"),
                *base_headers,
                ("Content-Length", str(len(partial))),
            ]
            self._finish(method, path, route, 206, headers, partial, cors_kind="site", range_kind=range_kind, item_id=ledger_item_id)
            return

        headers = [*base_headers, ("Content-Length", str(size))]
        self._finish(method, path, route, 200, headers, data, cors_kind="site", item_id=ledger_item_id)


class TrapHandler(BasePilotHandler):
    def do_GET(self) -> None:
        self._handle("GET")

    def do_HEAD(self) -> None:
        self._handle("HEAD")

    def do_POST(self) -> None:
        self._handle("POST")

    def do_OPTIONS(self) -> None:
        self._handle("OPTIONS")

    def _handle(self, method: str) -> None:
        path = _safe_path(self.path)
        payload = b'{"error":"forbidden_trap"}'
        headers = [("Content-Type", "application/json"), ("Cache-Control", "no-store")]
        written = self._write(method, 403, headers, payload)
        self._record(
            method=method,
            path=path,
            route="trap",
            status=403,
            request_bytes=0,
            response_bytes=written,
        )


# ---------------------------------------------------------------------------
# Media-only self-check
# ---------------------------------------------------------------------------


def _https_request(
    cluster: PilotCluster,
    origin: str,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
) -> tuple[int, dict[str, str], bytes]:
    parsed = urllib.parse.urlsplit(origin)
    if parsed.scheme != "https" or parsed.hostname != "127.0.0.1" or not parsed.port:
        raise RuntimeError("self-check only allows loopback HTTPS origins")
    context = ssl.create_default_context(cafile=str(cluster.cert_path))
    conn = http.client.HTTPSConnection("127.0.0.1", parsed.port, context=context, timeout=8)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        data = response.read()
        response_headers = {name.lower(): value for name, value in response.getheaders()}
        return response.status, response_headers, data
    finally:
        conn.close()


def _check(checks: list[dict[str, Any]], name: str, ok: bool, detail: dict[str, Any] | None = None) -> None:
    entry: dict[str, Any] = {"name": name, "ok": bool(ok)}
    if detail:
        entry.update(detail)
    checks.append(entry)


def _check_channel_aliases(cluster: PilotCluster, checks: list[dict[str, Any]]) -> None:
    """Validate the eight exact channel aliases, sliding live HLS, VOD, Range, CORS and ledger identity."""
    origin_header = {"Origin": cluster.site_origin}
    alias_ok = True
    alias_details: list[dict[str, Any]] = []
    for item_id, path, family in CHANNEL_MEDIA_ITEMS:
        status, headers, body = _https_request(cluster, cluster.media_origin, "GET", path, headers=origin_header)
        total = len(body)
        is_wav = family in {"music", "radio"}
        expected_type = "audio/wav" if is_wav else "application/vnd.apple.mpegurl"
        signature = b"RIFF" if is_wav else b"#EXT"
        head_status, head_headers, head_body = _https_request(
            cluster, cluster.media_origin, "HEAD", path, headers=origin_header
        )
        range_status, range_headers, range_body = _https_request(
            cluster, cluster.media_origin, "GET", path, headers={**origin_header, "Range": "bytes=0-15"}
        )
        miss_status, miss_headers, _ = _https_request(
            cluster, cluster.media_origin, "GET", path, headers={**origin_header, "Range": f"bytes={total + 64}-"}
        )
        item_ok = (
            status == 200
            and headers.get("content-type") == expected_type
            and body[:4] == signature
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and "access-control-allow-credentials" not in headers
            and headers.get("cache-control") == "no-store"
            and head_status == 200
            and head_body == b""
            and int(head_headers.get("content-length", "0")) == total
            and head_headers.get("accept-ranges") == "bytes"
            and range_status == 206
            and len(range_body) == 16
            and range_headers.get("content-range") == f"bytes 0-15/{total}"
            and range_headers.get("access-control-allow-origin") == cluster.site_origin
            and miss_status == 416
            and miss_headers.get("content-range") == f"bytes */{total}"
            and miss_headers.get("access-control-allow-origin") == cluster.site_origin
        )
        alias_ok = alias_ok and item_ok
        alias_details.append(
            {
                "item_id": item_id,
                "path": path,
                "ok": item_ok,
                "status": status,
                "bytes": total,
                "range_status": range_status,
                "range_416_status": miss_status,
            }
        )
    _check(checks, "channel-alias-http-cors-range", alias_ok, {"aliases": alias_details})

    total_segments = len(cluster._hls_segments.get("low", []))
    window = min(LIVE_HLS_WINDOW_SEGMENTS, total_segments)
    live_ok = True
    live_details: list[dict[str, Any]] = []
    for item_id in ("live-1", "live-2"):
        master_path = CHANNEL_MEDIA_PATHS[item_id]
        status, headers, body = _https_request(cluster, cluster.media_origin, "GET", master_path, headers=origin_header)
        master_text = body.decode("utf-8", errors="replace")
        expected_uris = [f"/hls/{name}/{item_id}.m3u8" for name, *_ in HLS_VARIANTS]
        variant_uris = [line.strip() for line in master_text.splitlines() if line.strip() and not line.startswith("#")]
        master_ok = (
            status == 200
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and "#EXT-X-STREAM-INF" in master_text
            and variant_uris == expected_uris
        )
        variants_ok = master_ok
        for variant_uri in variant_uris or expected_uris:
            v_status, v_headers, v_body = _https_request(
                cluster, cluster.media_origin, "GET", variant_uri, headers=origin_header
            )
            v_text = v_body.decode("utf-8", errors="replace")
            seq_match = re.search(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", v_text)
            segments = [line.strip() for line in v_text.splitlines() if line.strip() and not line.startswith("#")]
            variant_name = variant_uri.split("/")[2] if variant_uri.count("/") >= 3 else ""
            v_ok = (
                v_status == 200
                and v_headers.get("access-control-allow-origin") == cluster.site_origin
                and "#EXT-X-ENDLIST" not in v_text
                and "#EXT-X-PLAYLIST-TYPE:VOD" not in v_text
                and seq_match is not None
                and len(segments) == window
                and window < total_segments
                and all(re.fullmatch(r"seg_\d+\.ts", seg) for seg in segments)
                and f'#EXT-X-KEY:METHOD=AES-128,URI="{cluster.media_origin + HLS_KEY_ROUTE}"' in v_text
            )
            if segments:
                s_status, s_headers, s_body = _https_request(
                    cluster,
                    cluster.media_origin,
                    "GET",
                    f"/hls/{variant_name}/{segments[0]}",
                    headers={**origin_header, "Range": "bytes=0-187"},
                )
                v_ok = (
                    v_ok
                    and s_status == 206
                    and len(s_body) == 188
                    and s_headers.get("access-control-allow-origin") == cluster.site_origin
                )
            variants_ok = variants_ok and v_ok
        before = cluster.live_playlist(item_id, "low", at_seconds=0.0)
        after = cluster.live_playlist(item_id, "low", at_seconds=float(HLS_SEGMENT_SECONDS))
        before_match = re.search(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", before)
        after_match = re.search(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", after)
        slides = (
            before_match is not None
            and after_match is not None
            and int(after_match.group(1)) == int(before_match.group(1)) + 1
            and before != after
        )
        live_ok = live_ok and variants_ok and slides
        live_details.append(
            {
                "item_id": item_id,
                "ok": variants_ok and slides,
                "slides": slides,
                "variants": len(expected_uris),
                "window_segments": window,
            }
        )
    _check(checks, "channel-live-sliding-playlist", live_ok, {"channels": live_details})

    old_status, _, old_master = _https_request(cluster, cluster.media_origin, "GET", HLS_MASTER_PATH, headers=origin_header)
    vod_ok = True
    vod_details: list[dict[str, Any]] = []
    for item_id in ("vod-1", "vod-2"):
        path = CHANNEL_MEDIA_PATHS[item_id]
        status, headers, body = _https_request(cluster, cluster.media_origin, "GET", path, headers=origin_header)
        variants = [
            line.strip()
            for line in body.decode("utf-8", errors="replace").splitlines()
            if line.strip() and not line.startswith("#")
        ]
        item_ok = (
            status == 200
            and old_status == 200
            and body == old_master
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and len(variants) == len(HLS_VARIANTS)
        )
        for variant_path in variants:
            v_status, v_headers, v_body = _https_request(
                cluster, cluster.media_origin, "GET", variant_path, headers=origin_header
            )
            v_text = v_body.decode("utf-8", errors="replace")
            variant_name = variant_path.split("/")[2] if variant_path.count("/") >= 3 else ""
            segment_count = len(cluster._hls_segments.get(variant_name, []))
            v_segments = [line.strip() for line in v_text.splitlines() if line.strip() and not line.startswith("#")]
            item_ok = (
                item_ok
                and v_status == 200
                and v_headers.get("access-control-allow-origin") == cluster.site_origin
                and "#EXT-X-PLAYLIST-TYPE:VOD" in v_text
                and "#EXT-X-ENDLIST" in v_text
                and len(v_segments) == segment_count
                and segment_count > 0
            )
        vod_ok = vod_ok and item_ok
        vod_details.append({"item_id": item_id, "path": path, "ok": item_ok})
    _check(checks, "channel-vod-complete-hls", vod_ok, {"channels": vod_details})

    expected_routes = {"live": "media_live", "vod": "media_vod", "music": "media_music", "radio": "media_radio"}
    media_events = cluster.ledger_snapshot("media")
    identity_ok = True
    identity_details: list[dict[str, Any]] = []
    for item_id, path, family in CHANNEL_MEDIA_ITEMS:
        matches = [
            event
            for event in media_events
            if event.get("item_id") == item_id
            and event.get("path") == path
            and int(event.get("status", 0)) == 200
            and event.get("route") == expected_routes[family]
        ]
        identity_ok = identity_ok and bool(matches)
        identity_details.append({"item_id": item_id, "path": path, "events": len(matches)})
    _check(checks, "channel-alias-ledger-identity", identity_ok, {"aliases": identity_details})

    required_static = {
        "/scripts/direct-pilot/channels.js",
        "/scripts/direct-pilot/video-channels.js",
        "/scripts/direct-pilot/audio-channels.js",
        "/scripts/direct-pilot/vod-prefetch.js",
        "/public/assets/audio-session.js",
        "/public/assets/music-preferences.js",
        "/public/assets/vod-library.js",
    }
    _check(
        checks,
        "static-allowlist-exact",
        required_static.issubset(STATIC_ALLOWLIST)
        and all(path.startswith("/") and "*" not in path for path in STATIC_ALLOWLIST),
        {"entries": sorted(STATIC_ALLOWLIST)},
    )


def run_media_self_check(cluster: PilotCluster) -> dict[str, Any]:
    """Validate certificates, synthetic media, Range/CORS, AES HLS, and ledgers."""
    checks: list[dict[str, Any]] = []
    cluster.reset_ledgers()
    origin_header = {"Origin": cluster.site_origin}

    audio_status, audio_headers, audio_body = _https_request(cluster, cluster.media_origin, "GET", AUDIO_PATH, headers=origin_header)
    audio_total = len(audio_body)
    _check(
        checks,
        "audio-full-get",
        audio_status == 200
        and audio_total > 100_000
        and audio_body[:4] == b"RIFF"
        and audio_headers.get("content-type") == "audio/wav"
        and audio_headers.get("access-control-allow-origin") == cluster.site_origin
        and "access-control-allow-credentials" not in audio_headers,
        {"status": audio_status, "bytes": audio_total},
    )

    head_status, head_headers, head_body = _https_request(cluster, cluster.media_origin, "HEAD", AUDIO_PATH, headers=origin_header)
    _check(
        checks,
        "head-metadata",
        head_status == 200
        and head_body == b""
        and int(head_headers.get("content-length", "0")) == audio_total
        and head_headers.get("accept-ranges") == "bytes",
        {"status": head_status, "content_length": int(head_headers.get("content-length", "0"))},
    )

    range_status, range_headers, range_body = _https_request(
        cluster,
        cluster.media_origin,
        "GET",
        AUDIO_PATH,
        headers={**origin_header, "Range": "bytes=0-255"},
    )
    _check(
        checks,
        "range-206",
        range_status == 206
        and len(range_body) == 256
        and range_body[:4] == b"RIFF"
        and range_headers.get("content-range") == f"bytes 0-255/{audio_total}"
        and range_headers.get("access-control-allow-origin") == cluster.site_origin
        and "content-range" in range_headers.get("access-control-expose-headers", "").lower(),
        {"status": range_status, "bytes": len(range_body)},
    )

    miss_status, miss_headers, miss_body = _https_request(
        cluster,
        cluster.media_origin,
        "GET",
        AUDIO_PATH,
        headers={**origin_header, "Range": f"bytes={audio_total + 4096}-"},
    )
    _check(
        checks,
        "range-416",
        miss_status == 416
        and miss_body == b""
        and miss_headers.get("content-range") == f"bytes */{audio_total}"
        and miss_headers.get("access-control-allow-origin") == cluster.site_origin,
        {"status": miss_status, "bytes": len(miss_body)},
    )

    preflight_status, preflight_headers, _ = _https_request(
        cluster,
        cluster.media_origin,
        "OPTIONS",
        AUDIO_PATH,
        headers={
            **origin_header,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "Range",
        },
    )
    _check(
        checks,
        "cors-preflight",
        preflight_status == 204
        and preflight_headers.get("access-control-allow-origin") == cluster.site_origin
        and "range" in preflight_headers.get("access-control-allow-headers", "").lower()
        and "get" in preflight_headers.get("access-control-allow-methods", "").lower(),
        {"status": preflight_status},
    )

    no_origin_status, no_origin_headers, _ = _https_request(cluster, cluster.media_origin, "GET", AUDIO_PATH)
    wrong_origin_status, wrong_origin_headers, _ = _https_request(
        cluster,
        cluster.media_origin,
        "GET",
        AUDIO_PATH,
        headers={"Origin": cluster.trap_origin},
    )
    _check(
        checks,
        "cors-required",
        no_origin_status == 403
        and wrong_origin_status == 403
        and "access-control-allow-origin" not in no_origin_headers
        and "access-control-allow-origin" not in wrong_origin_headers,
        {"missing_origin_status": no_origin_status, "wrong_origin_status": wrong_origin_status},
    )

    master_status, master_headers, master_body = _https_request(
        cluster, cluster.media_origin, "GET", HLS_MASTER_PATH, headers=origin_header
    )
    master_text = master_body.decode("utf-8", errors="replace")
    variants = [
        line.strip()
        for line in master_text.splitlines()
        if line.strip() and not line.startswith("#") and not line.strip().endswith(".ts")
    ]
    _check(
        checks,
        "hls-master",
        master_status == 200
        and master_text.startswith("#EXTM3U")
        and master_text.count("#EXT-X-STREAM-INF") == len(HLS_VARIANTS)
        and len(variants) == len(HLS_VARIANTS)
        and master_headers.get("access-control-allow-origin") == cluster.site_origin,
        {"status": master_status, "variants": len(variants)},
    )

    variant_details: list[dict[str, Any]] = []
    all_variants_ok = True
    for variant_uri in variants:
        resolved_variant = urllib.parse.urljoin(cluster.media_origin + "/", variant_uri)
        variant_parsed = urllib.parse.urlsplit(resolved_variant)
        variant_path = variant_parsed.path
        v_status, v_headers, v_body = _https_request(
            cluster, cluster.media_origin, "GET", variant_path, headers=origin_header
        )
        playlist = v_body.decode("utf-8", errors="replace")
        key_match = re.search(r'#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)"', playlist)
        key_ok = False
        key_len = 0
        key_same_origin = False
        if key_match:
            key_url = urllib.parse.urljoin(resolved_variant, key_match.group(1))
            key_parsed = urllib.parse.urlsplit(key_url)
            key_same_origin = key_parsed.scheme == "https" and key_parsed.hostname == "127.0.0.1" and key_parsed.port == cluster.media_server.server_port
            k_status, _, k_body = _https_request(
                cluster, cluster.media_origin, "GET", key_parsed.path, headers=origin_header
            )
            key_len = len(k_body)
            key_ok = k_status == 200 and key_len == 16
        segments = [
            urllib.parse.urljoin(resolved_variant, line.strip())
            for line in playlist.splitlines()
            if line.strip() and not line.startswith("#")
        ]
        segment_same_origin = bool(segments) and all(
            urllib.parse.urlsplit(segment).port == cluster.media_server.server_port
            and urllib.parse.urlsplit(segment).hostname == "127.0.0.1"
            for segment in segments
        )
        segment_ok = False
        segment_size = 0
        encrypted_like = False
        if segments:
            first_segment_path = urllib.parse.urlsplit(segments[0]).path
            s_status, _, s_body = _https_request(
                cluster, cluster.media_origin, "GET", first_segment_path, headers=origin_header
            )
            segment_size = len(s_body)
            segment_ok = s_status == 200 and segment_size > 188 and segment_size % 16 == 0
            sync_count = sum(1 for offset in range(0, min(len(s_body), 188 * 4), 188) if s_body[offset : offset + 1] == b"\x47")
            encrypted_like = sync_count < 3
            seg_range_status, seg_range_headers, seg_range_body = _https_request(
                cluster,
                cluster.media_origin,
                "GET",
                first_segment_path,
                headers={**origin_header, "Range": "bytes=0-187"},
            )
            seg_range_ok = (
                seg_range_status == 206
                and len(seg_range_body) == 188
                and seg_range_headers.get("content-range", "").startswith("bytes 0-187/")
            )
            segment_ok = segment_ok and seg_range_ok
        variant_ok = (
            v_status == 200
            and v_headers.get("access-control-allow-origin") == cluster.site_origin
            and bool(key_match)
            and key_ok
            and key_same_origin
            and segment_same_origin
            and segment_ok
            and encrypted_like
        )
        all_variants_ok = all_variants_ok and variant_ok
        variant_details.append(
            {
                "ok": variant_ok,
                "key_bytes": key_len,
                "segments": len(segments),
                "segment_bytes": segment_size,
                "same_origin_resources": key_same_origin and segment_same_origin,
                "encrypted_like": encrypted_like,
            }
        )
    _check(
        checks,
        "hls-aes128-multilevel",
        all_variants_ok,
        {"variants": variant_details},
    )

    redirect_path = "/redirect-self-check.wav"
    trap_target = cluster.trap_origin + "/forbidden/redirect-self-check"
    cluster.set_redirect(redirect_path, trap_target)
    try:
        redirect_status, redirect_headers, _ = _https_request(
            cluster, cluster.media_origin, "GET", redirect_path, headers=origin_header
        )
    finally:
        cluster.clear_redirects()
    _check(
        checks,
        "redirect-fixture",
        redirect_status == 302
        and redirect_headers.get("location") == trap_target
        and redirect_headers.get("access-control-allow-origin") == cluster.site_origin,
        {"status": redirect_status},
    )

    _check_channel_aliases(cluster, checks)

    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    anonymous_ok = all(
        not event.get("has_cookie") and not event.get("has_authorization")
        for event in media_events
    )
    _check(
        checks,
        "media-requests-anonymous",
        anonymous_ok,
        {
            "requests": len(media_events),
            "with_cookie": sum(1 for event in media_events if event.get("has_cookie")),
            "with_authorization": sum(1 for event in media_events if event.get("has_authorization")),
        },
    )
    _check(
        checks,
        "trap-zero-hits-during-media-self-check",
        len(trap_events) == 0,
        {"requests": len(trap_events)},
    )

    # Check the media ledger does not hide a missing CORS header on successful
    # anonymous responses. Intentional missing/wrong-Origin 403s are excluded.
    successful = [
        event
        for event in media_events
        if int(event.get("status", 0)) in {200, 204, 206, 302, 416}
        and event.get("route") not in {"media_origin_rejected"}
    ]
    cors_ok = all(event.get("cors_origin_kind") == "site" for event in successful)
    _check(checks, "cors-headers-on-all-successful-media-responses", cors_ok, {"responses": len(successful)})

    ok = all(check["ok"] for check in checks)
    static_dependencies = static_dependency_report(cluster.repo_root)
    summary = {
        "ok": ok,
        "checks": checks,
        "fixture": {
            "audio_path": AUDIO_PATH,
            "hls_master_path": HLS_MASTER_PATH,
            "hls_variants": len(HLS_VARIANTS),
            "hls_encryption": "AES-128",
            "audio_bytes": audio_total,
            "audio_duration_seconds": AUDIO_DURATION_SECONDS,
            "hls_duration_seconds": HLS_DURATION_SECONDS,
            "channel_aliases": [
                {"item_id": item_id, "path": path, "family": family}
                for item_id, path, family in CHANNEL_MEDIA_ITEMS
            ],
            "live_window_segments": LIVE_HLS_WINDOW_SEGMENTS,
            "radio_mode": "finite-wav",
            "radio_duration_seconds": AUDIO_DURATION_SECONDS,
            "radio_limitation": RADIO_LIMITATION,
            "static_allowlist": sorted(STATIC_ALLOWLIST),
            "static_dependency_report": static_dependencies,
        },
        "ledger": cluster.ledger_summary(),
    }
    return summary


def _json_default(value: Any) -> Any:
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"not JSON serializable: {type(value).__name__}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Local HTTPS synthetic media self-check for MyTV direct pilot")
    parser.add_argument("--keep-temp", action="store_true", help="keep the temporary fixture directory for inspection")
    parser.add_argument("--json", action="store_true", help="print the sanitized JSON summary (default)")
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parents[2]
    cluster = PilotCluster(repo_root, keep_temp=args.keep_temp)
    try:
        cluster.prepare().start()
        result = run_media_self_check(cluster)
    finally:
        cluster.stop()

    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True, default=_json_default))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
