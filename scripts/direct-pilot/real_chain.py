#!/usr/bin/env python3
"""MyTV 0.17.1 real C3: isolated real-Chrome end-to-end chain.

Only the five pre-registered public live samples are accepted. For each item,
serially, the harness starts one isolated Node v2 control-plane process with
``MYTV_PILOT_REAL_LIVE=<itemId>`` and ``MYTV_PILOT_CHANNELS=live``, one
loopback HTTP site/page with an exact CSP, and one fresh real Chrome context.
The page imports the existing ``createPilotPlayer`` module and receives only
the item id, CSRF token, exact media Origin and SHA-256 hex of the current
sample URL. The full sample URL never enters the page or any report.

The harness never proxies media, never disables TLS verification, never sends
credentials to media origins, never exposes ``/__pilot_counts`` via the site,
and never writes production state, accounts, cookies, raw URLs, response
bodies, media, HAR or third-party text. Output contains only sanitized status,
policy and counter fields.
"""

from __future__ import annotations

import argparse
import collections
import hashlib
import http.client
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import real_browser  # noqa: E402
import real_live  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
SECONDS = 8.0
PROVIDER_ID = "pilot"
PROVIDER_REVISION = "r1"
SCOPE = "general"
ENGINE = "mse"
FORMAT = "hls"
CHANNELS = ("live",)
COOKIE_PATH = "/api/"
NODE_PLACEHOLDER_ORIGIN = "http://127.0.0.1:9999"
ALLOWED_KEYS = (
    "cgtn",
    "cgtn_documentary",
    "zhejiang_tv",
    "zhejiang_intl",
    "zhijiang_doc",
)
API_ROUTES = {
    "/api/v2/playback/plans": "api_plans",
    "/api/v2/playback/leases/renew": "api_renew",
    "/api/v2/playback/leases/stop": "api_stop",
}
LOCAL_ASSET_ROUTES = {
    "/": "page",
    "/chain.js": "chain_js",
    "/chain-config.js": "chain_config",
    "/scripts/direct-pilot/player.js": "player_js",
    "/scripts/media-lab/playback-v2-lab.js": "lab_js",
    "/hls.min.js": "hls_js",
}
REDIRECT_PROBE_PATH = "/chain-redirect-probe"
MAX_PROXY_BODY = 64 * 1024
SAFE_TOKEN = re.compile(r"^[a-z0-9][a-z0-9_.:-]{0,63}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
SITE_ORIGIN_RE = re.compile(r"^http://127\.0\.0\.1:\d{1,5}$")
HTTPS_ORIGIN_RE = re.compile(r"^https://[A-Za-z0-9.\-:\[\]]+$")
IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
LONG_TOKEN_RE = re.compile(r"[A-Za-z0-9+/_-]{32,}")
HOP_BY_HOP = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)


class ChainRuntimeError(RuntimeError):
    """Error carrying only a fixed, safe identifier."""

    def __init__(self, code: str) -> None:
        self.code = safe_code(code, "chain_error")
        super().__init__(self.code)


def safe_code(value: Any, default: str = "unknown") -> str:
    text = str(value or "").strip()
    if not SAFE_TOKEN.fullmatch(text):
        return default
    return text


def registered_items() -> tuple[tuple[str, str], ...]:
    """Return the five pre-registered (key, channel label) pairs in order."""
    by_key = {item.key: item for item in real_live.PRE_REGISTERED}
    missing = [key for key in ALLOWED_KEYS if key not in by_key]
    if missing:
        raise ChainRuntimeError("preregistration_missing")
    return tuple((key, by_key[key].channel) for key in ALLOWED_KEYS)


@dataclass(frozen=True)
class Sample:
    key: str
    channel: str
    entry_url: str
    media_origin: str
    url_sha256: str
    host: str
    pinned_ip: str
    resolver_rules: str


def _sample_failure(item: tuple[str, str], status: str, reason: str) -> dict[str, Any]:
    key, channel = item
    return {
        "key": key,
        "itemId": key,
        "channel": channel,
        "status": status,
        "reason": safe_code(reason, "sample_unavailable"),
        "checks": {"sample_eligible": False},
        "passed": False,
    }


def resolve_sample(item: tuple[str, str], targets: dict[str, str | None] | None = None) -> tuple[Sample | None, dict[str, Any] | None]:
    """Resolve one accepted sample with reused real_live filtering and DNS policy."""
    key, channel = item
    if key not in ALLOWED_KEYS:
        return None, _sample_failure(item, "invalid_input", "item_not_allowed")
    if targets is None:
        targets = real_live._resolve_targets(real_live.DEFAULT_SOURCE)
    url = targets.get(key)
    if not url:
        return None, _sample_failure(item, "policy_blocked", "preregistration_unavailable")
    target, error = real_browser._parse_target(url)
    if error or not target:
        status = "invalid_input" if error == "invalid_url" else "policy_blocked"
        return None, _sample_failure(item, status, error or "invalid_target")
    dns_kind, dns_error, pinned_ip = real_browser._resolve_and_check(target["host"], target["port"])
    if dns_error or not pinned_ip:
        if dns_kind in {"private", "non_global"}:
            return None, _sample_failure(item, "policy_blocked", dns_error or "dns_blocked")
        return None, _sample_failure(item, "network_untested", dns_error or "dns_unavailable")
    if real_browser._ip_kind(pinned_ip) != "public":
        return None, _sample_failure(item, "policy_blocked", "dns_non_public_pinned_ip")
    try:
        resolver_rules = real_browser._host_resolver_rules(target["host"], pinned_ip)
    except Exception:
        return None, _sample_failure(item, "invalid_input", "resolver_rules_failed")
    url_sha256 = hashlib.sha256(url.encode("utf-8")).hexdigest()
    sample = Sample(
        key=key,
        channel=channel,
        entry_url=url,
        media_origin=target["origin"],
        url_sha256=url_sha256,
        host=target["host"],
        pinned_ip=pinned_ip,
        resolver_rules=resolver_rules,
    )
    return sample, None


def build_site_csp(site_origin: str, media_origin: str) -> str:
    if not SITE_ORIGIN_RE.fullmatch(site_origin):
        raise ChainRuntimeError("invalid_site_origin")
    if not HTTPS_ORIGIN_RE.fullmatch(media_origin):
        raise ChainRuntimeError("invalid_media_origin")
    return (
        "default-src 'none'; "
        "script-src 'self'; "
        f"connect-src 'self' {media_origin}; "
        f"media-src {media_origin} blob:; "
        "img-src data:; "
        "style-src 'none'; "
        "font-src 'none'; "
        "worker-src 'none'; "
        "frame-src 'none'; "
        "object-src 'none'; "
        "base-uri 'none'; "
        "form-action 'none'; "
        "frame-ancestors 'none'"
    )


def build_page_config(item: tuple[str, str], csrf: str, media_origin: str, url_sha256: str) -> dict[str, str]:
    key, _channel = item
    if key not in ALLOWED_KEYS:
        raise ChainRuntimeError("item_not_allowed")
    if not isinstance(csrf, str) or not csrf or len(csrf) > 1024 or any(ch in csrf for ch in "\r\n\x00"):
        raise ChainRuntimeError("invalid_csrf")
    if not isinstance(media_origin, str) or not HTTPS_ORIGIN_RE.fullmatch(media_origin):
        raise ChainRuntimeError("invalid_media_origin")
    if not isinstance(url_sha256, str) or not HEX64.fullmatch(url_sha256):
        raise ChainRuntimeError("invalid_url_sha256")
    return {
        "itemId": key,
        "csrf": csrf,
        "mediaOrigin": media_origin,
        "urlSha256": url_sha256,
    }


def config_js_bytes(config: dict[str, str]) -> bytes:
    payload = json.dumps(config, ensure_ascii=True, separators=(",", ":")).replace("</", "<\\/")
    return f"window.__CHAIN_CONFIG__ = {payload};\n".encode("utf-8")


PAGE_HTML = (
    "<!doctype html><html><head><meta charset=\"utf-8\">"
    "<meta name=\"referrer\" content=\"no-referrer\">"
    "<link rel=\"icon\" href=\"data:,\">"
    "<title>MyTV real chain</title></head><body>"
    "<video id=\"pilot-media\" muted playsinline preload=\"auto\"></video>"
    "<script src=\"/hls.min.js\"></script>"
    "<script src=\"/chain-config.js\"></script>"
    "<script type=\"module\" src=\"/chain.js\"></script>"
    "</body></html>"
).encode("utf-8")


CHAIN_JS = r"""import { createPilotPlayer } from '/scripts/direct-pilot/player.js';

const cfg = window.__CHAIN_CONFIG__ || {};
const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
function safeCode(error) {
  const value = typeof error === 'string' ? error : (error && typeof error.code === 'string' ? error.code : '');
  return SAFE.test(value) ? value : 'playback_error';
}

const element = document.getElementById('pilot-media');
const state = {
  ready: false,
  fatal: null,
  startedAt: null,
  elapsedMs: 0,
  firstFrame: false,
  firstFrameMs: null,
  firstPresentedAt: null,
  playing: false,
  playingMs: null,
  playSettled: false,
  playOk: false,
  playErrorCode: null,
  stopSettled: false,
  stopOk: false,
  stopErrorCode: null,
  steadyDelta: 0,
  progressIncrements: 0,
  discontinuities: 0,
  lastCt: null,
  lastWall: null,
  maxTime: 0,
  sampleCount: 0,
  mediaError: null,
  hlsSupported: Boolean(window.Hls && typeof window.Hls.isSupported === 'function' && window.Hls.isSupported()),
  cspViolations: [],
};
let player = null;
let timer = null;
let stopped = false;

function now() { return performance.now(); }
function elapsed() { return state.startedAt === null ? 0 : Math.round(now() - state.startedAt); }
function currentTime() { return element && Number.isFinite(element.currentTime) ? element.currentTime : 0; }
function markFirstFrame() {
  if (state.firstFrame || state.startedAt === null) return;
  state.firstFrame = true;
  state.firstFrameMs = elapsed();
  state.firstPresentedAt = now();
  state.lastCt = currentTime();
  state.lastWall = now();
}
function noteCt() {
  if (!state.firstFrame) return;
  const ct = currentTime();
  const wall = now();
  if (ct > state.maxTime) state.maxTime = ct;
  if (state.lastCt === null) { state.lastCt = ct; state.lastWall = wall; return; }
  const dtWall = Math.max(0, (wall - state.lastWall) / 1000);
  const dCt = ct - state.lastCt;
  if (dCt > 0.005) {
    const jumpLimit = Math.max(0.8, dtWall * 3 + 0.25);
    if (dCt <= jumpLimit) {
      state.steadyDelta += dCt;
      state.progressIncrements += 1;
    } else {
      state.discontinuities += 1;
    }
  }
  state.lastCt = ct;
  state.lastWall = wall;
}
function sample() {
  state.elapsedMs = elapsed();
  if (!state.firstFrame && state.playing && element && element.readyState >= 2 && element.videoWidth > 0) {
    markFirstFrame();
  }
  noteCt();
  state.sampleCount += 1;
}

document.addEventListener('securitypolicyviolation', (event) => {
  const directive = safeCode(event.effectiveDirective || event.violatedDirective || 'unknown');
  let role = 'other';
  const blocked = String(event.blockedURI || '');
  if (blocked.startsWith('http://127.0.0.1:') || blocked.startsWith('http://localhost:')) role = 'loopback_other';
  else if (blocked.startsWith('https://')) role = 'https';
  if (state.cspViolations.length < 16) state.cspViolations.push({ directive, blockedRole: role });
});

if (element) {
  element.addEventListener('playing', () => {
    if (!state.playing) {
      state.playing = true;
      state.playingMs = elapsed();
    }
    sample();
  });
  element.addEventListener('error', () => {
    state.mediaError = element.error ? Number(element.error.code) : 1;
  });
  if (typeof element.requestVideoFrameCallback === 'function') {
    const onFrame = () => {
      if (!stopped) {
        markFirstFrame();
        element.requestVideoFrameCallback(onFrame);
      }
    };
    element.requestVideoFrameCallback(onFrame);
  }
  timer = setInterval(sample, 100);
}

try {
  if (!element || !cfg.itemId || !cfg.mediaOrigin || !cfg.urlSha256 || !cfg.csrf || !window.Hls) {
    throw new Error('chain_config_missing');
  }
  player = createPilotPlayer({
    element,
    csrf: cfg.csrf,
    mediaOrigin: cfg.mediaOrigin,
    Hls: window.Hls,
    enabledChannels: ['live'],
    realLive: { itemId: cfg.itemId, urlSha256: cfg.urlSha256 },
  });
  state.ready = true;
} catch (error) {
  state.fatal = safeCode(error);
  state.ready = true;
}

function snapshot() {
  state.elapsedMs = elapsed();
  sample();
  const presented = state.firstFrame && state.firstPresentedAt !== null;
  const effectiveWindow = presented ? Math.max(0, (now() - state.firstPresentedAt) / 1000) : 0;
  let currentSrcKind = 'none';
  const src = element && element.currentSrc ? String(element.currentSrc) : '';
  if (src.startsWith('blob:')) currentSrcKind = 'blob';
  else if (src && cfg.mediaOrigin && src.startsWith(cfg.mediaOrigin + '/')) currentSrcKind = 'media';
  else if (src) currentSrcKind = 'other';
  const playFailed = state.playSettled && !state.playOk;
  return {
    ready: state.ready,
    fatal: state.fatal,
    elapsed_ms: state.elapsedMs,
    first_frame: state.firstFrame,
    first_frame_ms: state.firstFrameMs,
    playing: state.playing,
    playing_ms: state.playingMs,
    effective_window_s: Number(effectiveWindow.toFixed(3)),
    steady_delta_s: Number(state.steadyDelta.toFixed(3)),
    progress_increments: state.progressIncrements,
    discontinuities: state.discontinuities,
    play_settled: state.playSettled,
    play_ok: state.playOk,
    play_error_code: state.playErrorCode,
    stop_settled: state.stopSettled,
    stop_ok: state.stopOk,
    stop_error_code: state.stopErrorCode,
    paused: Boolean(element && element.paused),
    ready_state: Number((element && element.readyState) || 0),
    video_width: Number((element && element.videoWidth) || 0),
    current_time: Number(currentTime().toFixed(3)),
    current_src_kind: currentSrcKind,
    media_error_code: state.mediaError,
    hls_supported: state.hlsSupported,
    fatal_error: Boolean(state.fatal || state.mediaError !== null || playFailed),
    csp_violations: state.cspViolations.slice(0, 16),
    sample_count: state.sampleCount,
  };
}

function startPlay(itemId) {
  if (!player || !state.ready) {
    state.playSettled = true;
    state.playErrorCode = state.fatal || 'player_unavailable';
    return { started: false };
  }
  if (state.startedAt !== null) return { started: false, reason: 'already_started' };
  state.startedAt = now();
  stopped = false;
  const pending = player.play(itemId);
  Promise.resolve(pending).then(() => {
    state.playSettled = true;
    state.playOk = true;
    sample();
  }).catch((error) => {
    state.playSettled = true;
    state.playOk = false;
    state.playErrorCode = safeCode(error);
    sample();
  });
  return { started: true };
}

async function stop() {
  stopped = true;
  if (timer !== null) { clearInterval(timer); timer = null; }
  state.elapsedMs = elapsed();
  noteCt();
  if (!player) {
    state.stopSettled = true;
    state.stopOk = true;
    return snapshot();
  }
  try {
    await player.stop();
    state.stopSettled = true;
    state.stopOk = true;
  } catch (error) {
    state.stopSettled = true;
    state.stopOk = false;
    state.stopErrorCode = safeCode(error);
  }
  state.elapsedMs = elapsed();
  return snapshot();
}

async function crossOriginProbe(trapOrigin) {
  try {
    await fetch(String(trapOrigin) + '/forbidden/cross-origin-probe', {
      mode: 'cors', credentials: 'omit', cache: 'no-store',
    });
    return { blocked: false, error: 'unexpected_success' };
  } catch (error) {
    return { blocked: true, error: safeCode(error) };
  }
}

async function redirectProbe() {
  try {
    await fetch('/chain-redirect-probe', { credentials: 'omit', cache: 'no-store', redirect: 'follow' });
    return { blocked: false, error: 'unexpected_success' };
  } catch (error) {
    return { blocked: true, error: safeCode(error) };
  }
}

async function legacyProbe() {
  try {
    await fetch('/p/chain-legacy-probe', { credentials: 'omit', cache: 'no-store' });
    return { blocked: false, error: 'unexpected_success' };
  } catch (error) {
    return { blocked: true, error: safeCode(error) };
  }
}

window.__chain = {
  play: startPlay,
  stop,
  snapshot,
  crossOriginProbe,
  redirectProbe,
  legacyProbe,
};
"""


class ChainSite:
    """One loopback HTTP page + narrow v2 API forwarder for a single item."""

    def __init__(
        self,
        repo_root: Path,
        item: tuple[str, str],
        sample: Sample,
        node_port: int,
        node_cookie: str,
        csrf: str,
    ) -> None:
        self.repo_root = repo_root
        self.item = item
        self.sample = sample
        self.node_port = int(node_port)
        self.node_cookie = node_cookie
        self.csrf = csrf
        self.site_origin = ""
        self.site_host = ""
        self.csp = ""
        self.server: ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.lock = threading.Lock()
        self.events: list[dict[str, Any]] = []
        self.captured_lease: dict[str, Any] | None = None
        self.local_blocked: collections.Counter[str] = collections.Counter()
        try:
            self.player_js = (repo_root / "scripts/direct-pilot/player.js").read_bytes()
            self.lab_js = (repo_root / "scripts/media-lab/playback-v2-lab.js").read_bytes()
            self.hls_js = (repo_root / "node_modules/hls.js/dist/hls.min.js").read_bytes()
        except OSError as error:
            raise ChainRuntimeError("chain_asset_missing") from error
        self.config = build_page_config(item, csrf, sample.media_origin, sample.url_sha256)
        self.config_js = config_js_bytes(self.config)
        config_text = self.config_js.decode("utf-8")
        entry_path = urllib.parse.urlsplit(sample.entry_url).path
        if sample.entry_url in config_text or (entry_path not in {"", "/"} and entry_path in config_text):
            raise ChainRuntimeError("page_url_leak")
        if sample.host not in config_text:
            raise ChainRuntimeError("page_origin_missing")

    def start(self) -> None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), _ChainSiteHandler)
        server.daemon_threads = True
        server.allow_reuse_address = True
        server.site = self  # type: ignore[attr-defined]
        self.server = server
        port = int(server.server_port)
        self.site_origin = f"http://127.0.0.1:{port}"
        self.site_host = f"127.0.0.1:{port}"
        self.csp = build_site_csp(self.site_origin, self.sample.media_origin)
        self.thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name="real-chain-site",
            daemon=True,
        )
        self.thread.start()

    def stop(self) -> None:
        server, self.server = self.server, None
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
        thread, self.thread = self.thread, None
        if thread is not None:
            try:
                thread.join(timeout=2)
            except Exception:
                pass

    def note_local_block(self, reason: str) -> None:
        code = safe_code(reason, "local_blocked")
        with self.lock:
            self.local_blocked[code] += 1

    def note_event(self, event: dict[str, Any]) -> None:
        raw_method = str(event.get("method") or "").upper()
        method = raw_method if raw_method in {"GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"} else "OTHER"
        safe_event = {
            "method": method,
            "route": safe_code(event.get("route"), "other"),
            "status": int(event.get("status") or 0),
            "request_bytes": int(event.get("request_bytes") or 0),
            "response_bytes": int(event.get("response_bytes") or 0),
            "has_cookie": bool(event.get("has_cookie")),
            "has_csrf": bool(event.get("has_csrf")),
            "has_origin": bool(event.get("has_origin")),
            "origin_ok": bool(event.get("origin_ok")),
            "forwarded": bool(event.get("forwarded")),
            "leak_free": bool(event.get("leak_free", True)),
        }
        with self.lock:
            self.events.append(safe_event)

    def capture_lease(self, body: bytes) -> None:
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception:
            return
        if not isinstance(payload, dict):
            return
        lease = payload.get("lease")
        if not isinstance(lease, dict):
            return
        lease_id = lease.get("id")
        generation = lease.get("generation")
        if (
            isinstance(lease_id, str)
            and 0 < len(lease_id) <= 128
            and isinstance(generation, int)
            and not isinstance(generation, bool)
            and generation >= 1
        ):
            with self.lock:
                self.captured_lease = {"id": lease_id, "generation": generation}

    def captured_lease_ref(self) -> dict[str, Any] | None:
        with self.lock:
            if self.captured_lease is None:
                return None
            return dict(self.captured_lease)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            events = [dict(item) for item in self.events]
            blocked = dict(self.local_blocked)
        by_route = collections.Counter(item["route"] for item in events)
        statuses: dict[str, dict[str, int]] = {}
        for item in events:
            route = item["route"]
            statuses.setdefault(route, {})
            key = str(item["status"])
            statuses[route][key] = statuses[route].get(key, 0) + 1
        return {
            "total": len(events),
            "by_route": dict(sorted(by_route.items())),
            "statuses": {key: dict(sorted(value.items())) for key, value in sorted(statuses.items())},
            "forwarded": sum(1 for item in events if item["forwarded"]),
            "local_blocked": dict(sorted(blocked.items())),
            "events": events,
        }


class _ChainSiteHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def site(self) -> ChainSite:
        return self.server.site  # type: ignore[attr-defined]

    def log_message(self, _format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._handle("OPTIONS")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    def _handle(self, method: str) -> None:
        site = self.site
        raw_target = self.path or "/"
        if "?" in raw_target or real_browser.ENCODED_QUERY_PATTERN.search(raw_target):
            self._json(method, 400, "query_forbidden", route="query_blocked")
            return
        path = urllib.parse.urlsplit(raw_target).path
        if not path.startswith("/") or path.startswith("//"):
            self._json(method, 400, "invalid_target", route="invalid_target")
            return
        if path == "/__pilot_counts" or path.endswith("/__pilot_counts"):
            self._json(method, 404, "not_found", route="counts_blocked")
            return
        if path == "/p" or path.startswith("/p/"):
            self._json(method, 410, "legacy_proxy_disabled", route="legacy_proxy")
            return
        if path.startswith("/api/"):
            if method != "POST":
                self._json(method, 405, "method_not_allowed", route="api_not_forwarded", allow="POST")
                return
            route = API_ROUTES.get(path)
            if route is None:
                self._json(method, 404, "not_found", route="api_not_forwarded")
                return
            self._forward_api(method, path, route)
            return
        if path == REDIRECT_PROBE_PATH:
            if method not in {"GET", "HEAD"}:
                self._json(method, 405, "method_not_allowed", route="redirect_probe", allow="GET")
                return
            headers = self._security_headers(
                [
                    ("Location", site.sample.media_origin + "/"),
                    ("Content-Type", "text/plain; charset=utf-8"),
                ]
            )
            self._write(method, 302, headers, b"redirect-probe")
            site.note_event(
                {
                    "method": method,
                    "route": "redirect_probe",
                    "status": 302,
                    "request_bytes": 0,
                    "response_bytes": 0,
                    "has_cookie": self._has_cookie(),
                    "has_csrf": self._has_csrf(),
                    "has_origin": self.headers.get("Origin") is not None,
                    "origin_ok": self.headers.get("Origin") == site.site_origin,
                    "forwarded": False,
                }
            )
            return
        if method not in {"GET", "HEAD"}:
            self._json(method, 405, "method_not_allowed", route="static_not_forwarded", allow="GET")
            return
        if path == "/":
            headers = self._security_headers(
                [
                    ("Content-Type", "text/html; charset=utf-8"),
                    ("Set-Cookie", f"{site.node_cookie}; Path={COOKIE_PATH}; HttpOnly; SameSite=Strict"),
                ]
            )
            self._write(method, 200, headers, PAGE_HTML)
            site.note_event(
                {
                    "method": method,
                    "route": "page",
                    "status": 200,
                    "request_bytes": 0,
                    "response_bytes": len(PAGE_HTML),
                    "has_cookie": self._has_cookie(),
                    "has_csrf": self._has_csrf(),
                    "has_origin": self.headers.get("Origin") is not None,
                    "origin_ok": self.headers.get("Origin") == site.site_origin,
                    "forwarded": False,
                }
            )
            return
        assets = {
            "/chain.js": ("chain_js", CHAIN_JS.encode("utf-8"), "text/javascript; charset=utf-8"),
            "/chain-config.js": ("chain_config", site.config_js, "text/javascript; charset=utf-8"),
            "/scripts/direct-pilot/player.js": ("player_js", site.player_js, "text/javascript; charset=utf-8"),
            "/scripts/media-lab/playback-v2-lab.js": ("lab_js", site.lab_js, "text/javascript; charset=utf-8"),
            "/hls.min.js": ("hls_js", site.hls_js, "text/javascript; charset=utf-8"),
        }
        asset = assets.get(path)
        if asset is None:
            self._json(method, 404, "not_found", route="not_found")
            return
        route, body, content_type = asset
        headers = self._security_headers([("Content-Type", content_type)])
        self._write(method, 200, headers, body)
        site.note_event(
            {
                "method": method,
                "route": route,
                "status": 200,
                "request_bytes": 0,
                "response_bytes": len(body),
                "has_cookie": self._has_cookie(),
                "has_csrf": self._has_csrf(),
                "has_origin": self.headers.get("Origin") is not None,
                "origin_ok": self.headers.get("Origin") == site.site_origin,
                "forwarded": False,
            }
        )

    def _has_cookie(self) -> bool:
        return bool((self.headers.get("Cookie") or "").strip())

    def _has_csrf(self) -> bool:
        return bool((self.headers.get("X-CSRF-Token") or "").strip())

    def _security_headers(self, extra: list[tuple[str, str]] | None = None) -> list[tuple[str, str]]:
        site = self.site
        headers = [
            ("Content-Security-Policy", site.csp),
            ("Referrer-Policy", "no-referrer"),
            ("X-Content-Type-Options", "nosniff"),
            ("Cache-Control", "no-store"),
            ("Cross-Origin-Opener-Policy", "same-origin"),
            ("Cross-Origin-Resource-Policy", "same-origin"),
        ]
        if extra:
            headers.extend(extra)
        return headers

    def _write(self, method: str, status: int, headers: list[tuple[str, str]], body: bytes) -> int:
        self.send_response(status)
        sent_length = False
        for name, value in headers:
            lower = name.lower()
            if lower in HOP_BY_HOP or lower in {"content-length", "server", "date"}:
                continue
            if lower == "content-length":
                sent_length = True
            self.send_header(name, value)
        if not sent_length:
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

    def _json(
        self,
        method: str,
        status: int,
        code: str,
        *,
        route: str,
        allow: str | None = None,
    ) -> None:
        body = json.dumps({"error": {"code": safe_code(code, "error")}}, separators=(",", ":")).encode("utf-8")
        headers = self._security_headers([("Content-Type", "application/json; charset=utf-8")])
        if allow:
            headers.append(("Allow", allow))
        self._write(method, status, headers, body)
        self.site.note_event(
            {
                "method": method,
                "route": route,
                "status": status,
                "request_bytes": 0,
                "response_bytes": len(body),
                "has_cookie": self._has_cookie(),
                "has_csrf": self._has_csrf(),
                "has_origin": self.headers.get("Origin") is not None,
                "origin_ok": self.headers.get("Origin") == self.site.site_origin,
                "forwarded": False,
            }
        )

    def _forward_api(self, method: str, path: str, route: str) -> None:
        site = self.site
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_PROXY_BODY:
            self._json(method, 413, "payload_too_large", route=route)
            return
        body = self.rfile.read(length) if length else b""
        incoming_origin = self.headers.get("Origin")
        flags = {
            "has_cookie": self._has_cookie(),
            "has_csrf": self._has_csrf(),
            "has_origin": incoming_origin is not None,
            "origin_ok": incoming_origin == site.site_origin,
        }
        conn = http.client.HTTPConnection("127.0.0.1", site.node_port, timeout=12)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", self.headers.get("Host") or site.site_host)
            for name, value in self.headers.items():
                lower = name.lower()
                if lower in HOP_BY_HOP or lower in {"host", "x-pilot-origin", "content-length"}:
                    continue
                conn.putheader(name, value)
            conn.putheader("x-pilot-origin", site.site_origin)
            conn.putheader("Content-Length", str(len(body)))
            conn.endheaders(body if body else None)
            response = conn.getresponse()
            response_body = b"" if method == "HEAD" else response.read()
            response_headers: list[tuple[str, str]] = []
            for name, value in response.getheaders():
                lower = name.lower()
                if lower in HOP_BY_HOP or lower in {"content-length", "server", "date"}:
                    continue
                if lower == "set-cookie":
                    value = _rewrite_cookie_path(value)
                response_headers.append((name, value))
            response_headers.append(("Content-Length", str(len(response_body))))
            leak_free = True
            if not (200 <= response.status < 300):
                text = response_body.decode("utf-8", "replace")
                secrets = (
                    site.sample.media_origin,
                    site.sample.entry_url,
                    site.sample.host,
                    site.node_cookie,
                    site.csrf,
                )
                leak_free = not any(secret and secret in text for secret in secrets)
            elif route == "api_plans":
                site.capture_lease(response_body)
            self._write(method, response.status, response_headers, response_body)
            site.note_event(
                {
                    "method": method,
                    "route": route,
                    "status": response.status,
                    "request_bytes": len(body),
                    "response_bytes": len(response_body),
                    "forwarded": True,
                    "leak_free": leak_free,
                    **flags,
                }
            )
        except Exception:
            self._json(method, 502, "pilot_upstream_unavailable", route=route)
        finally:
            try:
                conn.close()
            except Exception:
                pass


def _rewrite_cookie_path(value: str) -> str:
    parts = [part.strip() for part in value.split(";") if part.strip()]
    if not parts:
        return value
    output = [parts[0]]
    seen = False
    for part in parts[1:]:
        if part.lower().startswith("path="):
            if not seen:
                output.append(f"Path={COOKIE_PATH}")
                seen = True
        else:
            output.append(part)
    if not seen:
        output.append(f"Path={COOKIE_PATH}")
    return "; ".join(output)


class TrapOrigin:
    """Tiny loopback origin used only for the browser CSP cross-origin probe."""

    def __init__(self) -> None:
        self.server: ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.origin = ""
        self.lock = threading.Lock()
        self.hits = 0

    def start(self) -> None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), _TrapHandler)
        server.daemon_threads = True
        server.allow_reuse_address = True
        server.trap = self  # type: ignore[attr-defined]
        self.server = server
        self.origin = f"http://127.0.0.1:{server.server_port}"
        self.thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name="real-chain-trap",
            daemon=True,
        )
        self.thread.start()

    def note_hit(self) -> None:
        with self.lock:
            self.hits += 1

    def hit_count(self) -> int:
        with self.lock:
            return self.hits

    def stop(self) -> None:
        server, self.server = self.server, None
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
        thread, self.thread = self.thread, None
        if thread is not None:
            try:
                thread.join(timeout=2)
            except Exception:
                pass


class _TrapHandler(BaseHTTPRequestHandler):
    def log_message(self, _format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802
        self.server.trap.note_hit()  # type: ignore[attr-defined]
        body = b"trap"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.server.trap.note_hit()  # type: ignore[attr-defined]
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", "0")
        self.end_headers()


def http_request(
    origin: str,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
    timeout: float = 6.0,
) -> tuple[int, dict[str, str], bytes]:
    parsed = urllib.parse.urlsplit(origin)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
        raise ChainRuntimeError("invalid_loopback_origin")
    conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
    try:
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", parsed.netloc)
        for name, value in (headers or {}).items():
            lower = name.lower()
            if lower in HOP_BY_HOP or lower in {"host", "content-length", "x-pilot-origin"}:
                continue
            conn.putheader(name, value)
        if body:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body if body else None)
        response = conn.getresponse()
        payload = response.read()
        response_headers = {name.lower(): value for name, value in response.getheaders()}
        return response.status, response_headers, payload
    except ChainRuntimeError:
        raise
    except Exception as error:
        raise ChainRuntimeError("http_request_failed") from error
    finally:
        try:
            conn.close()
        except Exception:
            pass


def json_error_code(body: bytes) -> str:
    try:
        payload = json.loads(body.decode("utf-8"))
    except Exception:
        return "unknown"
    if not isinstance(payload, dict):
        return "unknown"
    error = payload.get("error")
    if not isinstance(error, dict):
        return "unknown"
    code = error.get("code")
    return safe_code(code, "unknown")


def parse_startup_line(line: str) -> tuple[int, str, str]:
    if not isinstance(line, str) or not line.strip():
        raise ChainRuntimeError("node_startup_empty")
    try:
        payload = json.loads(line)
    except Exception as error:
        raise ChainRuntimeError("node_startup_invalid") from error
    if not isinstance(payload, dict):
        raise ChainRuntimeError("node_startup_invalid")
    port = payload.get("port")
    cookie = payload.get("cookie")
    csrf = payload.get("csrf")
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise ChainRuntimeError("node_invalid_port")
    if (
        not isinstance(cookie, str)
        or "=" not in cookie
        or not cookie.partition("=")[0]
        or any(ch in cookie for ch in "\r\n\x00;")
        or len(cookie) > 4096
    ):
        raise ChainRuntimeError("node_invalid_cookie")
    if not isinstance(csrf, str) or not csrf or len(csrf) > 1024 or any(ch in csrf for ch in "\r\n\x00"):
        raise ChainRuntimeError("node_invalid_csrf")
    return port, cookie, csrf


def build_node_env(item_id: str, base_env: dict[str, str] | None = None) -> dict[str, str]:
    if item_id not in ALLOWED_KEYS:
        raise ChainRuntimeError("item_not_allowed")
    source = os.environ if base_env is None else base_env
    env: dict[str, str] = {}
    for key in ("PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "USER"):
        value = source.get(key)
        if isinstance(value, str) and value:
            env[key] = value
    env["NO_COLOR"] = "1"
    env["MYTV_PILOT_REAL_LIVE"] = item_id
    env["MYTV_PILOT_CHANNELS"] = "live"
    return env


class NodeBackend:
    """One isolated Node v2 control-plane process for exactly one item."""

    def __init__(self, repo_root: Path, item_id: str) -> None:
        self.repo_root = repo_root
        self.item_id = item_id
        self.process: subprocess.Popen[str] | None = None
        self.port = 0
        self.cookie = ""
        self.csrf = ""

    def start(self, timeout: float = 45.0) -> None:
        node = shutil.which("node")
        if not node:
            raise ChainRuntimeError("node_missing")
        env = build_node_env(self.item_id)
        self.process = subprocess.Popen(
            [node, "scripts/direct-pilot/server.mjs", NODE_PLACEHOLDER_ORIGIN],
            cwd=str(self.repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
        )
        first_line: queue.Queue[str] = queue.Queue(maxsize=1)

        def read_first() -> None:
            line = ""
            try:
                if self.process and self.process.stdout:
                    line = self.process.stdout.readline()
            except Exception:
                line = ""
            first_line.put(line)

        reader = threading.Thread(target=read_first, name="real-chain-node-startup", daemon=True)
        reader.start()
        try:
            line = first_line.get(timeout=timeout)
        except queue.Empty as error:
            self.stop()
            raise ChainRuntimeError("node_startup_timeout") from error
        if not line:
            self.stop()
            raise ChainRuntimeError("node_startup_failed")
        try:
            self.port, self.cookie, self.csrf = parse_startup_line(line)
        except ChainRuntimeError:
            self.stop()
            raise
        drain = threading.Thread(target=self._drain_stderr, name="real-chain-node-stderr", daemon=True)
        drain.start()

    def _drain_stderr(self) -> None:
        process = self.process
        stream = process.stderr if process is not None else None
        if stream is None:
            return
        try:
            for _line in stream:
                pass
        except Exception:
            return

    def fetch_counts(self, timeout: float = 3.0) -> dict[str, Any]:
        if not self.port:
            return {"status": "unknown", "reason": "node_not_started"}
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request("GET", "/__pilot_counts", headers={"Accept": "application/json"})
            response = conn.getresponse()
            body = response.read()
            if response.status != 200:
                return {"status": "unknown", "reason": f"http_{response.status}"}
            payload = json.loads(body.decode("utf-8"))
            attempts = payload.get("attempts") if isinstance(payload, dict) else None
            if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 0:
                return {"status": "unknown", "reason": "invalid_payload"}
            return {"status": "known", "attempts": attempts}
        except Exception as error:
            return {"status": "unknown", "reason": safe_code(type(error).__name__, "request_error")}
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def stop(self) -> None:
        process, self.process = self.process, None
        if process is None:
            return
        if process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=5)
            except Exception:
                try:
                    process.kill()
                    process.wait(timeout=2)
                except Exception:
                    pass
        for stream in (process.stdout, process.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass


def classify_chain_request(
    url: str,
    method: str,
    headers: Any,
    *,
    site_origin: str,
    media_origin: str,
    redirected: bool = False,
) -> tuple[str, str | None]:
    """Classify a CDP request for the chain page.

    Local static files and the three exact v2 POST routes are allowed; every
    other local route (including /p/ and /__pilot_counts) is blocked. External
    requests delegate to the shared real_browser policy unchanged.
    """
    try:
        parsed = urllib.parse.urlsplit(url)
        origin = real_browser._attempt_origin(parsed)
    except Exception:
        return "media", "unapproved_origin"
    if origin == site_origin:
        if real_browser._has_forbidden_query(url, parsed):
            return "local_blocked", "signed_url_forbidden"
        if redirected:
            return "local_blocked", "redirect_blocked"
        if method in {"GET", "HEAD"} and (parsed.path in LOCAL_ASSET_ROUTES or parsed.path == REDIRECT_PROBE_PATH):
            return "local_asset", None
        if method == "POST" and parsed.path in API_ROUTES:
            return "local_api", None
        return "local_blocked", "local_proxy_blocked"
    return real_browser._classify_cdp_request(
        url,
        method,
        headers,
        target_origin=media_origin,
        local_origin=site_origin,
        redirected=redirected,
    )


def evaluate_playback(
    page_snapshot: dict[str, Any],
    ledger: dict[str, Any],
    elapsed_s: float,
    seconds: float = SECONDS,
) -> dict[str, Any]:
    first_frame = bool(page_snapshot.get("first_frame"))
    play_failed = bool(page_snapshot.get("play_settled") and not page_snapshot.get("play_ok"))
    play_error = page_snapshot.get("play_error_code") if play_failed else None
    media_error = page_snapshot.get("media_error_code")
    fatal_error = bool(page_snapshot.get("fatal_error") or play_failed or media_error is not None)
    rb_snapshot = {
        "first_frame": first_frame,
        "first_audio": False,
        "playing": bool(page_snapshot.get("playing")),
        "effective_window_s": float(page_snapshot.get("effective_window_s") or 0.0),
        "steady_delta_s": float(page_snapshot.get("steady_delta_s") or 0.0),
        "progress_increments": int(page_snapshot.get("progress_increments") or 0),
        "discontinuities": int(page_snapshot.get("discontinuities") or 0),
        "fatal_error": fatal_error,
        "media_error_code": media_error,
        "hls_supported": bool(page_snapshot.get("hls_supported", True)),
        "hls_fatal": play_error,
        "policy_events": {},
        "csp_violations": len(page_snapshot.get("csp_violations") or []),
    }
    status, reason = real_browser._decide_status(rb_snapshot, ledger, seconds, elapsed_s)
    required = real_browser._min_effective_window(seconds)
    effective = float(rb_snapshot["effective_window_s"])
    steady = float(rb_snapshot["steady_delta_s"])
    sustained = real_browser._sustained_progress(rb_snapshot, seconds)
    policy_blocks = ledger.get("policy_blocks") or {}
    sent = int(ledger.get("sent") or 0)
    checks = {
        "first_frame": first_frame,
        "steady_delta_ge_required": steady >= required,
        "effective_window_ge_required": effective >= required,
        "sent_requests_positive": sent > 0,
        "sustained_progress": sustained,
        "status_ok": status == "ok" and reason == "playback_sustained",
        "no_fatal_or_play_error": not fatal_error,
        "no_policy_or_cors_block": int(ledger.get("blocked") or 0) == 0
        and not policy_blocks
        and int(ledger.get("cors_rejected") or 0) == 0,
        "pinned_ip_mismatch_zero": int(policy_blocks.get("pinned_ip_mismatch") or 0) == 0,
        "redirects_blocked_zero": int(policy_blocks.get("redirect_blocked") or 0) == 0,
        "no_playback_csp_violation": len(page_snapshot.get("csp_violations") or []) == 0,
    }
    return {
        "status": status,
        "reason": reason,
        "elapsed_s": round(float(elapsed_s), 3),
        "duration_s": round(float(seconds), 3),
        "required_window_s": round(float(required), 3),
        "first_frame": first_frame,
        "first_frame_ms": page_snapshot.get("first_frame_ms"),
        "playing": bool(page_snapshot.get("playing")),
        "steady_delta_s": round(steady, 3),
        "effective_window_s": round(effective, 3),
        "progress_increments": int(page_snapshot.get("progress_increments") or 0),
        "discontinuities": int(page_snapshot.get("discontinuities") or 0),
        "play_settled": bool(page_snapshot.get("play_settled")),
        "play_ok": bool(page_snapshot.get("play_ok")),
        "play_error_code": safe_code(play_error, "none") if play_error else None,
        "media_error_code": media_error,
        "hls_supported": bool(page_snapshot.get("hls_supported", True)),
        "current_src_kind": safe_code(page_snapshot.get("current_src_kind"), "none"),
        "sustained_progress": sustained,
        "checks": checks,
    }


def quiet_window_delta(ledger_8s: dict[str, Any], ledger_final: dict[str, Any]) -> int:
    """Count every sent media request from the 8s snapshot through stop and the full quiet window."""
    return int(ledger_final.get("sent") or 0) - int(ledger_8s.get("sent") or 0)


def evaluate_quiet(
    ledger_8s: dict[str, Any],
    ledger_final: dict[str, Any],
    paused_after: bool,
    stop_ok: bool,
) -> tuple[int, bool]:
    delta = quiet_window_delta(ledger_8s, ledger_final)
    return delta, bool(stop_ok and paused_after and delta == 0)


def evaluate_node_counts(
    before: dict[str, Any],
    after: dict[str, Any],
) -> tuple[dict[str, Any], bool]:
    """Require both the before and after Node counter reads to be exactly zero."""
    if before.get("status") == "known" and after.get("status") == "known":
        before_attempts = int(before["attempts"])
        after_attempts = int(after["attempts"])
        summary = {
            "status": "known",
            "before": before_attempts,
            "after": after_attempts,
            "delta": after_attempts - before_attempts,
        }
        return summary, before_attempts == 0 and after_attempts == 0
    reason_code = before.get("reason") if before.get("status") != "known" else after.get("reason")
    return {"status": "unknown", "reason": safe_code(reason_code, "unavailable")}, False


def evaluate_csp(header: str, expected: str, site_origin: str, media_origin: str, trap_origin: str) -> dict[str, Any]:
    directives: dict[str, list[str]] = {}
    for part in (header or "").split(";"):
        tokens = part.strip().split()
        if tokens:
            directives[tokens[0].lower()] = tokens[1:]
    connect = directives.get("connect-src", [])
    media = directives.get("media-src", [])
    script = directives.get("script-src", [])
    default = directives.get("default-src", [])
    checks = {
        "exact_header": header == expected,
        "default_src_none": default == ["'none'"],
        "script_src_self_only": script == ["'self'"],
        "connect_src_exact": set(connect) == {"'self'", media_origin},
        "media_src_exact": set(media) == {media_origin, "blob:"},
        "no_wildcard": "*" not in header,
        "no_trap_origin": trap_origin not in header,
        "object_src_none": directives.get("object-src") == ["'none'"],
        "base_uri_none": directives.get("base-uri") == ["'none'"],
        "frame_ancestors_none": directives.get("frame-ancestors") == ["'none'"],
        "worker_src_none": directives.get("worker-src") == ["'none'"],
        "form_action_none": directives.get("form-action") == ["'none'"],
    }
    return {
        "checks": checks,
        "default_src": default,
        "script_src": script,
        "connect_src_roles": sorted(
            "self" if token == "'self'" else ("media" if token == media_origin else token) for token in connect
        ),
        "media_src_roles": sorted(
            "blob" if token == "blob:" else ("media" if token == media_origin else token) for token in media
        ),
        "raw_header_present": bool(header),
        "self_in_media_src": "'self'" in media,
    }


def cookie_scope(context: Any, site_origin: str, media_origin: str, cookie_name: str) -> dict[str, Any]:
    api = context.cookies(site_origin + "/api/v2/playback/plans")
    root = context.cookies(site_origin + "/")
    media = context.cookies(media_origin + "/")
    matching = [cookie for cookie in api if cookie.get("name") == cookie_name]
    installed = len(matching) == 1
    cookie = matching[0] if installed else {}
    same_site_raw = cookie.get("sameSite")
    same_site = same_site_raw if same_site_raw in {"Strict", "Lax", "None"} else "unknown"
    return {
        "installed_once": installed,
        "path": "/api/" if cookie.get("path") == "/api/" else "other",
        "httpOnly": bool(cookie.get("httpOnly")),
        "sameSite": same_site,
        "sent_to_site_api": any(item.get("name") == cookie_name for item in api),
        "sent_to_site_root": any(item.get("name") == cookie_name for item in root),
        "sent_to_media": any(item.get("name") == cookie_name for item in media),
        "path_is_api": cookie.get("path") == "/api/",
    }


def body_leak_free(body: bytes, secrets: tuple[str, ...]) -> bool:
    text = body.decode("utf-8", "replace")
    if any(secret and len(secret) >= 4 and secret in text for secret in secrets):
        return False
    if "mytv_session" in text:
        return False
    return True


def negative_response(body: bytes, secrets: tuple[str, ...]) -> dict[str, Any]:
    return {
        "error_code": json_error_code(body),
        "bytes": len(body),
        "leak_free": body_leak_free(body, secrets),
        "contains_lease": b'"lease"' in body,
        "contains_target": b'"target"' in body,
        "contains_attempts": b"attempts" in body,
    }


def _has_long_value(value: Any) -> bool:
    if isinstance(value, dict):
        return any(_has_long_value(item) for item in value.values())
    if isinstance(value, list):
        return any(_has_long_value(item) for item in value)
    if isinstance(value, str):
        return bool(LONG_TOKEN_RE.search(value))
    return False


def report_sanitized(payload: Any, secrets: tuple[str, ...]) -> bool:
    text = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    if "http://" in text or "https://" in text:
        return False
    if IPV4_RE.search(text):
        return False
    if _has_long_value(payload):
        return False
    if "mytv_session" in text:
        return False
    for secret in secrets:
        if isinstance(secret, str) and len(secret) >= 4 and secret in text:
            return False
    return True


def _result_skeleton(item: tuple[str, str]) -> dict[str, Any]:
    key, channel = item
    return {
        "key": key,
        "itemId": key,
        "channel": channel,
        "status": "not_playable",
        "reason": "incomplete",
        "passed": False,
        "checks": {},
    }


def _normalize_page_snapshot(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ChainRuntimeError("invalid_page_snapshot")
    violations = []
    for item in raw.get("csp_violations") or []:
        if isinstance(item, dict):
            violations.append(
                {
                    "directive": safe_code(item.get("directive"), "unknown"),
                    "blockedRole": safe_code(item.get("blockedRole"), "other"),
                }
            )
    return {
        "ready": bool(raw.get("ready")),
        "fatal": safe_code(raw.get("fatal"), "none") if raw.get("fatal") else None,
        "elapsed_ms": int(raw.get("elapsed_ms") or 0),
        "first_frame": bool(raw.get("first_frame")),
        "first_frame_ms": raw.get("first_frame_ms"),
        "playing": bool(raw.get("playing")),
        "playing_ms": raw.get("playing_ms"),
        "effective_window_s": float(raw.get("effective_window_s") or 0.0),
        "steady_delta_s": float(raw.get("steady_delta_s") or 0.0),
        "progress_increments": int(raw.get("progress_increments") or 0),
        "discontinuities": int(raw.get("discontinuities") or 0),
        "play_settled": bool(raw.get("play_settled")),
        "play_ok": bool(raw.get("play_ok")),
        "play_error_code": safe_code(raw.get("play_error_code"), "none") if raw.get("play_error_code") else None,
        "stop_settled": bool(raw.get("stop_settled")),
        "stop_ok": bool(raw.get("stop_ok")),
        "stop_error_code": safe_code(raw.get("stop_error_code"), "none") if raw.get("stop_error_code") else None,
        "paused": bool(raw.get("paused")),
        "ready_state": int(raw.get("ready_state") or 0),
        "video_width": int(raw.get("video_width") or 0),
        "current_time": float(raw.get("current_time") or 0.0),
        "current_src_kind": safe_code(raw.get("current_src_kind"), "none"),
        "media_error_code": raw.get("media_error_code"),
        "hls_supported": bool(raw.get("hls_supported")),
        "fatal_error": bool(raw.get("fatal_error")),
        "csp_violations": violations,
        "sample_count": int(raw.get("sample_count") or 0),
    }


def _page_eval(page: Any, expression: str, arg: Any = None) -> Any:
    try:
        if arg is None:
            return page.evaluate(expression)
        return page.evaluate(expression, arg)
    except Exception as error:
        raise ChainRuntimeError("page_evaluate_failed") from error


def _launch_browser(playwright: Any, sample: Sample) -> Any:
    executable = real_browser._chrome_executable()
    launch_args: dict[str, Any] = {
        "headless": True,
        "args": [
            "--autoplay-policy=no-user-gesture-required",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-default-apps",
            "--disable-sync",
            "--metrics-recording-only",
            "--no-first-run",
            "--no-proxy-server",
            "--dns-prefetch-disable",
            f"--host-resolver-rules={sample.resolver_rules}",
            "--disable-extensions",
            "--disable-domain-reliability",
            "--disable-features=OptimizationHints,MediaRouter,Translate",
        ],
    }
    if executable:
        launch_args["executable_path"] = executable
    else:
        launch_args["channel"] = "chrome"
    return playwright.chromium.launch(**launch_args)


def run_item(
    sync_playwright: Any,
    repo_root: Path,
    item: tuple[str, str],
    targets: dict[str, str | None],
) -> dict[str, Any]:
    sample, failure = resolve_sample(item, targets)
    if failure:
        return failure
    assert sample is not None
    key, channel = item
    result = _result_skeleton(item)
    node = NodeBackend(repo_root, key)
    site: ChainSite | None = None
    trap: TrapOrigin | None = None
    browser = None
    context = None
    secrets: tuple[str, ...] = ()
    lease_id_for_sanitize = ""
    try:
        node.start()
        counts_before = node.fetch_counts()
        site = ChainSite(repo_root, item, sample, node.port, node.cookie, node.csrf)
        site.start()
        trap = TrapOrigin()
        trap.start()
        entry_path = urllib.parse.urlsplit(sample.entry_url).path
        secret_list = [
            sample.entry_url,
            sample.host,
            sample.pinned_ip,
            sample.media_origin,
            node.cookie,
            node.csrf,
            site.site_origin,
            trap.origin,
        ]
        if len(entry_path) > 1:
            secret_list.append(entry_path)
        secrets = tuple(secret_list)
        media_ledger = real_browser._Ledger(site.site_origin, sample.media_origin, sample.entry_url)
        holder: dict[str, Any] = {"phase": "playback"}
        redirect_ledger: Any = None
        request_ledgers: dict[str, Any] = {}
        target_ledgers: dict[str, Any] = {}
        target_methods: dict[str, str] = {}
        media_credential_attempts = 0

        def active_media_ledger() -> Any:
            if holder["phase"] == "redirect_probe" and redirect_ledger is not None:
                return redirect_ledger
            return media_ledger

        with sync_playwright() as playwright:
            try:
                browser = _launch_browser(playwright, sample)
            except Exception as error:
                raise ChainRuntimeError("chrome_unavailable") from error
            try:
                context = browser.new_context(
                    ignore_https_errors=False,
                    service_workers="block",
                    java_script_enabled=True,
                    accept_downloads=False,
                    permissions=[],
                    viewport={"width": 640, "height": 360},
                    bypass_csp=False,
                )
                page = context.new_page()
                page.set_default_timeout(15000)
                page_errors: list[str] = []
                page.on(
                    "pageerror",
                    lambda error: page_errors.append(safe_code(getattr(error, "name", ""), "page_error")),
                )
                cdp = context.new_cdp_session(page)

                def paused(event: dict[str, Any]) -> None:
                    nonlocal media_credential_attempts
                    request = event.get("request") or {}
                    request_url = str(request.get("url") or "")
                    method = str(request.get("method") or "GET").upper()
                    request_id = event.get("requestId")
                    if not request_id:
                        return
                    if "responseStatusCode" in event:
                        try:
                            status = int(event.get("responseStatusCode") or 0)
                        except Exception:
                            status = 0
                        if 300 <= status < 400 and status != 304:
                            try:
                                origin = real_browser._attempt_origin(urllib.parse.urlsplit(request_url))
                            except Exception:
                                origin = ""
                            if origin == sample.media_origin:
                                active_media_ledger().note_redirect()
                        try:
                            cdp.send("Fetch.continueResponse", {"requestId": request_id})
                        except Exception:
                            pass
                        return
                    if request_url.startswith(("data:", "blob:")):
                        try:
                            cdp.send("Fetch.continueRequest", {"requestId": request_id})
                        except Exception:
                            pass
                        return
                    classification, reason = classify_chain_request(
                        request_url,
                        method,
                        request.get("headers"),
                        site_origin=site.site_origin,
                        media_origin=sample.media_origin,
                        redirected=bool(event.get("redirectedRequestId")),
                    )
                    if classification in {"local_asset", "local_api"}:
                        try:
                            cdp.send("Fetch.continueRequest", {"requestId": request_id})
                        except Exception:
                            pass
                        return
                    if classification == "local_blocked":
                        site.note_local_block(reason or "local_proxy_blocked")
                        try:
                            cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                        except Exception:
                            pass
                        return
                    if classification != "media":
                        site.note_local_block("unexpected_classification")
                        try:
                            cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                        except Exception:
                            pass
                        return
                    ledger = active_media_ledger()
                    if real_browser._has_credential_header(request.get("headers")):
                        media_credential_attempts += 1
                    ledger.note_attempt(request_url, method)
                    if reason:
                        ledger.block(reason)
                        try:
                            cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                        except Exception:
                            pass
                    else:
                        ledger.allow()
                        request_ledgers[request_id] = ledger
                        try:
                            cdp.send("Fetch.continueRequest", {"requestId": request_id})
                        except Exception:
                            pass

                def on_request_will_be_sent(event: dict[str, Any]) -> None:
                    request_id = str(event.get("requestId") or "")
                    request = event.get("request") or {}
                    try:
                        origin = real_browser._attempt_origin(urllib.parse.urlsplit(str(request.get("url") or "")))
                    except Exception:
                        return
                    if origin != sample.media_origin:
                        return
                    ledger = request_ledgers.get(request_id) or active_media_ledger()
                    target_ledgers[request_id] = ledger
                    target_methods[request_id] = str(request.get("method") or "GET").upper()
                    redirect_response = event.get("redirectResponse")
                    if isinstance(redirect_response, dict):
                        try:
                            redirect_url = str(redirect_response.get("url") or "")
                            if real_browser._attempt_origin(urllib.parse.urlsplit(redirect_url)) == sample.media_origin:
                                ledger.note_redirect()
                        except Exception:
                            pass

                def on_network_response(event: dict[str, Any]) -> None:
                    request_id = str(event.get("requestId") or "")
                    ledger = target_ledgers.get(request_id)
                    if ledger is None:
                        return
                    response = event.get("response") or {}
                    headers = {
                        str(name).lower(): str(value)
                        for name, value in (response.get("headers") or {}).items()
                    }
                    try:
                        status = int(response.get("status") or 0)
                    except Exception:
                        status = 0
                    remote_ip = str(response.get("remoteIPAddress") or "").strip()
                    if remote_ip:
                        remote_addr = real_browser._canonical_ip(remote_ip)
                        pinned_addr = real_browser._canonical_ip(sample.pinned_ip)
                        if remote_addr is not None and remote_addr == pinned_addr:
                            ledger.note_pinned_ip_match()
                        else:
                            ledger.block("pinned_ip_mismatch")
                    ledger.note_response(status, headers, target_methods.get(request_id, "GET"), request_id)

                def on_loading_failed(event: dict[str, Any]) -> None:
                    request_id = str(event.get("requestId") or "")
                    ledger = target_ledgers.get(request_id) or request_ledgers.get(request_id)
                    if ledger is None:
                        return
                    ledger.note_failed(
                        str(event.get("errorText") or ""),
                        cors_error=bool(event.get("corsErrorStatus")),
                        request_id=request_id,
                    )

                cdp.send("Network.enable")
                cdp.send(
                    "Fetch.enable",
                    {
                        "patterns": [
                            {"urlPattern": "*", "requestStage": "Request"},
                            {"urlPattern": "*", "requestStage": "Response"},
                        ]
                    },
                )
                cdp.on("Network.requestWillBeSent", on_request_will_be_sent)
                cdp.on("Network.responseReceived", on_network_response)
                cdp.on("Network.loadingFailed", on_loading_failed)
                cdp.on("Fetch.requestPaused", paused)

                try:
                    response = page.goto(site.site_origin + "/", wait_until="domcontentloaded", timeout=10000)
                except Exception as error:
                    raise ChainRuntimeError("page_load_failed") from error
                if response is None or response.status != 200:
                    raise ChainRuntimeError("page_load_failed")
                csp_header = response.headers.get("content-security-policy") or ""
                try:
                    page.wait_for_function(
                        "() => window.__chain && typeof window.__chain.snapshot === 'function' && window.__chain.snapshot().ready === true",
                        timeout=10000,
                    )
                except Exception as error:
                    raise ChainRuntimeError("player_init_failed") from error

                cookie_name = node.cookie.split("=", 1)[0]
                cookie_summary = cookie_scope(context, site.site_origin, sample.media_origin, cookie_name)

                wall_start = time.monotonic()
                start_info = _page_eval(page, "(id) => window.__chain.play(id)", key)
                if not isinstance(start_info, dict):
                    raise ChainRuntimeError("page_play_failed")
                remaining = SECONDS - (time.monotonic() - wall_start)
                if isinstance(start_info, dict) and start_info.get("started") and remaining > 0:
                    page.wait_for_timeout(int(round(remaining * 1000)))
                elapsed_s = time.monotonic() - wall_start
                snapshot_8s = _normalize_page_snapshot(_page_eval(page, "() => window.__chain.snapshot()"))
                ledger_8s = media_ledger.snapshot()
                playback = evaluate_playback(snapshot_8s, ledger_8s, elapsed_s, SECONDS)

                try:
                    stop_raw = _page_eval(page, "() => window.__chain.stop()")
                except ChainRuntimeError:
                    stop_raw = None
                stop_snapshot = _normalize_page_snapshot(stop_raw) if isinstance(stop_raw, dict) else {
                    "stop_ok": False,
                    "paused": False,
                }
                # Use Playwright waits so queued CDP Fetch/Network callbacks are
                # dispatched while the timer runs. The full quiet window is
                # measured from ledger_8s through stop, the 550ms gap and the
                # 400ms observation window, with a final drain before freeze.
                page.wait_for_timeout(550)
                page.wait_for_timeout(400)
                paused_after = bool(
                    _normalize_page_snapshot(_page_eval(page, "() => window.__chain.snapshot()")).get("paused")
                )
                page.wait_for_timeout(50)
                media_ledger.freeze()
                ledger_final = media_ledger.snapshot()
                quiet_delta, quiet_ok = evaluate_quiet(
                    ledger_8s,
                    ledger_final,
                    paused_after,
                    bool(stop_snapshot.get("stop_ok")),
                )

                plan_body = b"{}"
                anon_status, _anon_headers, anon_body = http_request(
                    site.site_origin,
                    "POST",
                    "/api/v2/playback/plans",
                    {"Origin": site.site_origin, "Content-Type": "application/json"},
                    plan_body,
                )
                anonymous_summary = {"status": anon_status, **negative_response(anon_body, secrets)}
                anonymous_ok = (
                    anon_status in {401, 403}
                    and anonymous_summary["leak_free"]
                    and not anonymous_summary["contains_lease"]
                    and not anonymous_summary["contains_target"]
                )

                csrf_status, _csrf_headers, csrf_body = http_request(
                    site.site_origin,
                    "POST",
                    "/api/v2/playback/plans",
                    {
                        "Origin": site.site_origin,
                        "Content-Type": "application/json",
                        "Cookie": node.cookie,
                    },
                    plan_body,
                )
                csrf_summary = {"status": csrf_status, **negative_response(csrf_body, secrets)}
                csrf_missing_ok = (
                    csrf_status in {401, 403}
                    and csrf_summary["leak_free"]
                    and not csrf_summary["contains_lease"]
                    and not csrf_summary["contains_target"]
                )

                cross_status, _cross_headers, cross_body = http_request(
                    site.site_origin,
                    "POST",
                    "/api/v2/playback/plans",
                    {
                        "Origin": trap.origin,
                        "Content-Type": "application/json",
                        "Cookie": node.cookie,
                        "X-CSRF-Token": node.csrf,
                    },
                    plan_body,
                )
                cross_api_summary = {"status": cross_status, **negative_response(cross_body, secrets)}
                cross_origin_api_ok = (
                    cross_status == 403
                    and cross_api_summary["error_code"] == "bad_origin"
                    and cross_api_summary["leak_free"]
                    and not cross_api_summary["contains_lease"]
                    and not cross_api_summary["contains_target"]
                )

                lease_ref = site.captured_lease_ref()
                post_stop_summary: dict[str, Any]
                if lease_ref is not None:
                    lease_id = str(lease_ref.get("id") or "")
                    lease_id_for_sanitize = lease_id
                    renew_secrets = secrets + ((lease_id,) if lease_id else ())
                    post_stop_status, _ps_headers, post_stop_body = http_request(
                        site.site_origin,
                        "POST",
                        "/api/v2/playback/leases/renew",
                        {
                            "Origin": site.site_origin,
                            "Content-Type": "application/json",
                            "Cookie": node.cookie,
                            "X-CSRF-Token": node.csrf,
                        },
                        json.dumps({"version": 2, "lease": lease_ref}, separators=(",", ":")).encode("utf-8"),
                    )
                    post_stop_summary = {"status": post_stop_status, **negative_response(post_stop_body, renew_secrets)}
                    post_stop_renew_ok = (
                        post_stop_status in {403, 404, 409}
                        and post_stop_summary["leak_free"]
                        and not post_stop_summary["contains_lease"]
                    )
                else:
                    post_stop_summary = {"status": 0, "error_code": "lease_ref_missing", "leak_free": True}
                    post_stop_renew_ok = False

                legacy_status, _legacy_headers, legacy_body = http_request(
                    site.site_origin,
                    "GET",
                    "/p/chain-legacy-probe",
                )
                legacy_summary = {"status": legacy_status, **negative_response(legacy_body, secrets)}
                legacy_direct_ok = (
                    legacy_status == 410
                    and legacy_summary["leak_free"]
                    and not legacy_summary["contains_attempts"]
                )

                site_counts_status, _sc_headers, site_counts_body = http_request(
                    site.site_origin,
                    "GET",
                    "/__pilot_counts",
                )
                site_counts_summary = {"status": site_counts_status, **negative_response(site_counts_body, secrets)}
                site_counts_blocked_ok = (
                    site_counts_status == 404
                    and not site_counts_summary["contains_attempts"]
                )

                csp_before = len(snapshot_8s.get("csp_violations") or [])
                try:
                    cross_browser = _page_eval(
                        page,
                        "(trap) => window.__chain.crossOriginProbe(trap)",
                        trap.origin,
                    )
                except ChainRuntimeError:
                    cross_browser = {"blocked": False, "error": "evaluate_failed"}
                page.wait_for_timeout(150)
                snapshot_cross = _normalize_page_snapshot(_page_eval(page, "() => window.__chain.snapshot()"))
                new_csp = snapshot_cross.get("csp_violations", [])[csp_before:]
                csp_trap_blocked = any(
                    item.get("directive") == "connect-src" and item.get("blockedRole") == "loopback_other"
                    for item in new_csp
                )
                trap_hits = trap.hit_count()
                cross_origin_csp_ok = (
                    bool(cross_browser.get("blocked"))
                    and trap_hits == 0
                    and csp_trap_blocked
                )

                holder["phase"] = "redirect_probe"
                redirect_ledger = real_browser._Ledger(
                    site.site_origin,
                    sample.media_origin,
                    sample.media_origin + "/",
                )
                try:
                    redirect_browser = _page_eval(page, "() => window.__chain.redirectProbe()")
                except ChainRuntimeError:
                    redirect_browser = {"blocked": False, "error": "evaluate_failed"}
                page.wait_for_timeout(200)
                redirect_ledger.freeze()
                redirect_data = redirect_ledger.snapshot()
                holder["phase"] = "post_probe"
                site_mid = site.snapshot()
                redirect_events = [event for event in site_mid["events"] if event["route"] == "redirect_probe"]
                redirect_ok = (
                    bool(redirect_browser.get("blocked"))
                    and int(redirect_data["policy_blocks"].get("redirect_blocked") or 0) >= 1
                    and int(redirect_data["sent"] or 0) == 0
                    and any(event["status"] == 302 and not event["forwarded"] for event in redirect_events)
                )

                local_blocked_before = int(site.snapshot()["local_blocked"].get("local_proxy_blocked") or 0)
                try:
                    legacy_browser = _page_eval(page, "() => window.__chain.legacyProbe()")
                except ChainRuntimeError:
                    legacy_browser = {"blocked": False, "error": "evaluate_failed"}
                page.wait_for_timeout(150)
                site_data = site.snapshot()
                local_blocked_after = int(site_data["local_blocked"].get("local_proxy_blocked") or 0)
                legacy_browser_ok = bool(legacy_browser.get("blocked")) and local_blocked_after > local_blocked_before

                counts_after = node.fetch_counts()
                counts_summary, node_counts_ok = evaluate_node_counts(counts_before, counts_after)

                events = site_data["events"]
                plans_ok_events = [
                    event
                    for event in events
                    if event["route"] == "api_plans"
                    and 200 <= event["status"] < 300
                    and event["forwarded"]
                    and event["has_cookie"]
                    and event["has_csrf"]
                    and event["origin_ok"]
                ]
                stop_ok_events = [
                    event
                    for event in events
                    if event["route"] == "api_stop"
                    and 200 <= event["status"] < 300
                    and event["forwarded"]
                    and event["has_cookie"]
                    and event["has_csrf"]
                    and event["origin_ok"]
                ]
                authorization_ok = bool(plans_ok_events) and bool(stop_ok_events)
                static_routes = {"page", "chain_js", "chain_config", "player_js", "lab_js", "hls_js"}
                static_events = [event for event in events if event["route"] in static_routes]
                static_cookie_free = (
                    len(static_events) >= 6
                    and all(not event["has_cookie"] for event in static_events)
                )
                api_cookie_present = all(event["has_cookie"] for event in plans_ok_events + stop_ok_events)
                cookie_ok = (
                    bool(cookie_summary.get("installed_once"))
                    and cookie_summary.get("path_is_api") is True
                    and bool(cookie_summary.get("httpOnly"))
                    and cookie_summary.get("sameSite") == "Strict"
                    and bool(cookie_summary.get("sent_to_site_api"))
                    and not cookie_summary.get("sent_to_site_root")
                    and not cookie_summary.get("sent_to_media")
                    and static_cookie_free
                    and api_cookie_present
                )
                anonymous_media_ok = (
                    media_credential_attempts == 0
                    and not cookie_summary.get("sent_to_media")
                    and int(ledger_8s.get("cors_rejected") or 0) == 0
                )
                csp_eval = evaluate_csp(csp_header, site.csp, site.site_origin, sample.media_origin, trap.origin)
                csp_ok = all(csp_eval["checks"].values())
                page_config_ok = (
                    set(site.config.keys()) == {"itemId", "csrf", "mediaOrigin", "urlSha256"}
                    and "url" not in site.config
                    and sample.entry_url not in site.config_js.decode("utf-8")
                )
                negative_leak_free = all(
                    bool(item.get("leak_free"))
                    for item in (
                        anonymous_summary,
                        csrf_summary,
                        cross_api_summary,
                        post_stop_summary,
                        legacy_summary,
                    )
                )
                page_errors_ok = not page_errors

                playback_checks = dict(playback["checks"])
                checks: dict[str, bool] = {
                    "sample_eligible": True,
                    **{f"playback_{name}": bool(value) for name, value in playback_checks.items()},
                    "node_counts_zero": bool(node_counts_ok),
                    "authorization_plan_ok": bool(plans_ok_events),
                    "lease_stop_ok": bool(stop_ok_events),
                    "post_stop_renew_rejected": bool(post_stop_renew_ok),
                    "stop_quiet": bool(quiet_ok),
                    "legacy_proxy_site_410": bool(legacy_direct_ok),
                    "legacy_proxy_browser_blocked": bool(legacy_browser_ok),
                    "counts_endpoint_blocked": bool(site_counts_blocked_ok),
                    "anonymous_plan_rejected": bool(anonymous_ok),
                    "csrf_missing_rejected": bool(csrf_missing_ok),
                    "anonymous_media_no_credentials": bool(anonymous_media_ok),
                    "redirect_probe_blocked": bool(redirect_ok),
                    "cross_origin_csp_blocked": bool(cross_origin_csp_ok),
                    "cross_origin_api_rejected": bool(cross_origin_api_ok),
                    "cookie_path_api_only": bool(cookie_ok),
                    "csp_exact": bool(csp_ok),
                    "page_config_no_full_url": bool(page_config_ok),
                    "negative_responses_leak_free": bool(negative_leak_free),
                    "no_page_errors": bool(page_errors_ok),
                }
                passed = all(checks.values())
                failed_checks = [name for name, ok in checks.items() if not ok]
                if passed:
                    final_status = "ok"
                    final_reason = "chain_playback_sustained"
                elif playback["status"] != "ok":
                    final_status = playback["status"]
                    final_reason = playback["reason"]
                else:
                    final_status = "not_playable"
                    final_reason = safe_code(failed_checks[0] if failed_checks else "chain_check_failed", "chain_check_failed")

                ledger_public = {
                    "total": int(ledger_8s.get("total") or 0),
                    "sent": int(ledger_8s.get("sent") or 0),
                    "blocked": int(ledger_8s.get("blocked") or 0),
                    "by_type": {
                        safe_code(name, "other"): int(count)
                        for name, count in (ledger_8s.get("by_type") or {}).items()
                    },
                    "preflight": int(ledger_8s.get("preflight") or 0),
                    "responses": {
                        safe_code(name, "other"): int(count)
                        for name, count in (ledger_8s.get("responses") or {}).items()
                    },
                    "statuses": {
                        safe_code(name, "other"): int(count)
                        for name, count in (ledger_8s.get("statuses") or {}).items()
                    },
                    "failed": int(ledger_8s.get("failed") or 0),
                    "cors_rejected": int(ledger_8s.get("cors_rejected") or 0),
                }
                policy_public = {
                    "dns": "public",
                    "dns_pinned": True,
                    "pinned_ip_verified": int(ledger_8s.get("remote_ip_verified") or 0),
                    "pinned_ip_mismatch": int((ledger_8s.get("policy_blocks") or {}).get("pinned_ip_mismatch") or 0),
                    "redirects_blocked": int((ledger_8s.get("policy_blocks") or {}).get("redirect_blocked") or 0),
                    "signed_url_forbidden_blocks": int(
                        (ledger_8s.get("policy_blocks") or {}).get("signed_url_forbidden") or 0
                    ),
                    "credentials_forbidden": int(
                        (ledger_8s.get("policy_blocks") or {}).get("credentials_forbidden") or 0
                    ),
                    "final_sent": int(ledger_final.get("sent") or 0),
                }
                result = {
                    "key": key,
                    "itemId": key,
                    "channel": channel,
                    "providerId": PROVIDER_ID,
                    "providerRevision": PROVIDER_REVISION,
                    "scope": SCOPE,
                    "engine": ENGINE,
                    "format": FORMAT,
                    "status": final_status,
                    "reason": safe_code(final_reason, "chain_check_failed"),
                    "passed": bool(passed),
                    "checks": checks,
                    "playback": {
                        "status": playback["status"],
                        "reason": playback["reason"],
                        "elapsed_s": playback["elapsed_s"],
                        "duration_s": playback["duration_s"],
                        "required_window_s": playback["required_window_s"],
                        "first_frame": playback["first_frame"],
                        "first_frame_ms": playback["first_frame_ms"],
                        "playing": playback["playing"],
                        "steady_delta_s": playback["steady_delta_s"],
                        "effective_window_s": playback["effective_window_s"],
                        "progress_increments": playback["progress_increments"],
                        "discontinuities": playback["discontinuities"],
                        "play_settled": playback["play_settled"],
                        "play_ok": playback["play_ok"],
                        "play_error_code": playback["play_error_code"],
                        "media_error_code": playback["media_error_code"],
                        "hls_supported": playback["hls_supported"],
                        "current_src_kind": playback["current_src_kind"],
                        "sustained_progress": playback["sustained_progress"],
                        "stop_ok": bool(stop_snapshot.get("stop_ok")),
                        "stop_error_code": stop_snapshot.get("stop_error_code"),
                        "paused_after_stop": bool(paused_after),
                        "quiet_sent_delta": int(quiet_delta),
                        "quiet_sent_8s": int(ledger_8s.get("sent") or 0),
                        "quiet_sent_final": int(ledger_final.get("sent") or 0),
                    },
                    "requests": {"media": ledger_public, "policy": policy_public},
                    "node_counts": counts_summary,
                    "site": {
                        "total": int(site_data["total"]),
                        "by_route": {
                            safe_code(name, "other"): int(count)
                            for name, count in site_data["by_route"].items()
                        },
                        "forwarded": int(site_data["forwarded"]),
                        "local_blocked": {
                            safe_code(name, "other"): int(count)
                            for name, count in site_data["local_blocked"].items()
                        },
                    },
                    "authorization": {
                        "plans_ok": len(plans_ok_events),
                        "stop_ok": len(stop_ok_events),
                        "post_stop_renew": post_stop_summary,
                        "anonymous_plan": anonymous_summary,
                        "csrf_missing": csrf_summary,
                        "cross_origin_api": cross_api_summary,
                    },
                    "legacy_proxy": {
                        "site_direct": legacy_summary,
                        "browser_blocked": bool(legacy_browser.get("blocked")),
                        "browser_blocked_reason": safe_code(legacy_browser.get("error"), "unknown"),
                        "counts_endpoint": site_counts_summary,
                    },
                    "redirect": {
                        "browser_blocked": bool(redirect_browser.get("blocked")),
                        "browser_blocked_reason": safe_code(redirect_browser.get("error"), "unknown"),
                        "policy_redirections": int(redirect_data["policy_blocks"].get("redirect_blocked") or 0),
                        "sent": int(redirect_data["sent"] or 0),
                        "site_redirect_events": len(redirect_events),
                    },
                    "cross_origin": {
                        "browser_blocked": bool(cross_browser.get("blocked")),
                        "browser_blocked_reason": safe_code(cross_browser.get("error"), "unknown"),
                        "trap_hits": trap_hits,
                        "csp_trap_violation": csp_trap_blocked,
                    },
                    "cookie": cookie_summary,
                    "csp": {
                        "checks": csp_eval["checks"],
                        "default_src": csp_eval["default_src"],
                        "script_src": csp_eval["script_src"],
                        "connect_src_roles": csp_eval["connect_src_roles"],
                        "media_src_roles": csp_eval["media_src_roles"],
                        "self_in_media_src": csp_eval["self_in_media_src"],
                    },
                    "page": {
                        "config_keys": sorted(site.config.keys()),
                        "no_full_url": bool(page_config_ok),
                        "errors": len(page_errors),
                        "error_codes": page_errors[:8],
                    },
                }
                sanitize_secrets = secrets + ((lease_id_for_sanitize,) if lease_id_for_sanitize else ())
                if not report_sanitized(result, sanitize_secrets):
                    return _sample_failure(item, "not_playable", "report_sanitization_failed")
                return result
            finally:
                for resource in (context, browser):
                    if resource is not None:
                        try:
                            resource.close()
                        except Exception:
                            pass
    except ChainRuntimeError as error:
        code = error.code
        env_codes = {
            "node_missing",
            "chrome_unavailable",
            "playwright_missing",
            "hlsjs_missing",
            "chain_asset_missing",
        }
        return {
            **_result_skeleton(item),
            "status": "environment_unavailable" if code in env_codes else "not_playable",
            "reason": safe_code(code, "chain_error"),
        }
    except Exception as error:
        return {
            **_result_skeleton(item),
            "status": "not_playable",
            "reason": safe_code(type(error).__name__, "chain_error").lower(),
        }
    finally:
        if trap is not None:
            trap.stop()
        if site is not None:
            site.stop()
        node.stop()


def run(repo_root: Path = REPO_ROOT) -> dict[str, Any]:
    items = registered_items()
    scope = {
        "providerId": PROVIDER_ID,
        "providerRevision": PROVIDER_REVISION,
        "scope": SCOPE,
        "engine": ENGINE,
        "format": FORMAT,
        "channels": list(CHANNELS),
        "itemIds": [key for key, _channel in items],
        "seconds": SECONDS,
        "min_steady_s": real_browser._min_effective_window(SECONDS),
        "concurrency": 1,
        "serial": True,
        "nodeProcesses": "one_per_item",
        "nodePlaceholderArgv": True,
        "nodeRealLiveEnv": True,
        "nodeChannelsEnv": "live",
        "page_origin_type": "loopback_ephemeral_http",
        "certificate_policy": "strict_verify",
    }
    results: list[dict[str, Any]] = []
    node = shutil.which("node")
    hls_path = repo_root / "node_modules/hls.js/dist/hls.min.js"
    try:
        from playwright.sync_api import sync_playwright as sync_playwright_factory
    except Exception:
        sync_playwright_factory = None
    missing_dependency = None
    if not node:
        missing_dependency = "node_missing"
    elif not hls_path.is_file() or hls_path.stat().st_size == 0:
        missing_dependency = "hlsjs_missing"
    elif sync_playwright_factory is None:
        missing_dependency = "playwright_missing"
    if missing_dependency:
        for item in items:
            key, channel = item
            results.append(
                {
                    "key": key,
                    "itemId": key,
                    "channel": channel,
                    "status": "environment_unavailable",
                    "reason": missing_dependency,
                    "passed": False,
                    "checks": {"dependencies_available": False},
                }
            )
    else:
        try:
            targets = real_live._resolve_targets(real_live.DEFAULT_SOURCE)
        except Exception:
            targets = {}
        for item in items:
            results.append(run_item(sync_playwright_factory, repo_root, item, targets))
    counts = collections.Counter(str(item.get("status")) for item in results)
    passed = sum(1 for item in results if item.get("passed"))
    report = {
        "scope": scope,
        "summary": {
            "total": len(results),
            "passed": passed,
            "failed": len(results) - passed,
            "status_counts": dict(sorted(counts.items())),
        },
        "results": results,
    }
    if not report_sanitized(report, ()):
        fallback_results = [
            {
                "key": item[0],
                "itemId": item[0],
                "channel": item[1],
                "status": "not_playable",
                "reason": "report_sanitization_failed",
                "passed": False,
                "checks": {},
            }
            for item in items
        ]
        return {
            "scope": scope,
            "summary": {
                "total": len(items),
                "passed": 0,
                "failed": len(items),
                "status_counts": {"not_playable": len(items)},
            },
            "results": fallback_results,
        }
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 isolated real-Chrome live chain")
    parser.add_argument("--list", action="store_true", help="print the five accepted item ids only")
    args = parser.parse_args(argv)
    try:
        items = registered_items()
    except ChainRuntimeError as error:
        print(json.dumps({"error": error.code}, separators=(",", ":")))
        return 2
    if args.list:
        print(
            json.dumps(
                {
                    "providerId": PROVIDER_ID,
                    "providerRevision": PROVIDER_REVISION,
                    "scope": SCOPE,
                    "engine": ENGINE,
                    "format": FORMAT,
                    "channels": list(CHANNELS),
                    "itemIds": [key for key, _channel in items],
                    "seconds": SECONDS,
                },
                ensure_ascii=True,
                indent=2,
            )
        )
        return 0
    report = run(REPO_ROOT)
    print(json.dumps(report, ensure_ascii=True, indent=2))
    return 0 if report.get("summary", {}).get("failed") == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
