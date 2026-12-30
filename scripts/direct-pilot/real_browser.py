#!/usr/bin/env python3
"""Shared local-only real Chrome probe for MyTV 0.17.1 direct-pilot.

Shared interface (sync, for A3/A4):
    probe(url: str, kind: Literal["hls", "audio", "video"], seconds: float = 8) -> dict

The function launches a fresh real Google Chrome context and a local read-only
safe page on 127.0.0.1. It never proxies media, follows redirects, ignores TLS
certificates, sends credentials, contacts private targets, or accepts public
URLs from a CLI. It accepts only queryless public anonymous HTTPS targets:
any non-empty query or encoded question mark on the entry URL, a CDP subrequest,
or an HLS child resource is blocked before egress. The target host is resolved
once; non-public or unknown resolution fails closed, and Chrome pins the
verified public IP with ``--host-resolver-rules`` while keeping the original
host, SNI, and certificate validation. The returned dict always has status,
reason, duration/progress, first-frame/audio-proxy/playing state, page-origin
type, and sanitized request counters; it never contains a URL, hostname, IP
address, body, header value, HAR, or media bytes. ``seconds`` accepts 1..30
inclusive (A4 depends on 30).

Sustained playback requires sent requests > 0, a first frame/audio proxy, both
the effective window after that first signal and steady media-time progress
>=60% of the whole observation interval (not just 60% of a late effective
window), at least two normal increments, and no fatal playback error. Large
jumps are ignored as seeks.

status values:
  ok                    first frame/audio, sent request and sustained progress observed
  partial               some playback signal but not all acceptance criteria
  not_playable          source reached and failed/stalled under strict policy
  policy_blocked        strict query/origin/TLS/credential/redirect/private policy hit
  network_untested      DNS/network prevented a source verdict
  environment_unavailable  Chrome, Playwright, local hls.js, or loopback unavailable
  invalid_input         invalid kind or observation duration
"""

from __future__ import annotations

import ipaddress
import os
import re
import socket
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

KINDS = ("hls", "audio", "video")
MAX_SECONDS = 30.0
DNS_TIMEOUT_SECONDS = 2.0
SUSTAINED_PROGRESS_RATIO = 0.60
ENCODED_QUERY_PATTERN = re.compile(r"%(?:25)*3[fF]")
REQUEST_TYPES = (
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
LOCAL_PATHS = frozenset({"/", "/probe.js", "/hls.min.js"})
CREDENTIAL_HEADERS = frozenset({"authorization", "cookie", "proxy-authorization"})
VIRTUAL_IP_NET = ipaddress.ip_network("198.18.0.0/15")


def _min_effective_window(seconds: float) -> float:
    if seconds <= 0:
        return 0.0
    return float(seconds) * SUSTAINED_PROGRESS_RATIO


def _base_result(kind: Any, seconds: float, status: str, reason: str) -> dict[str, Any]:
    return {
        "status": status,
        "reason": reason,
        "kind": kind if kind in KINDS else "unknown",
        "page_origin_type": "none",
        "duration_s": round(float(seconds), 3),
        "elapsed_s": 0.0,
        "first_frame": False,
        "first_frame_ms": None,
        "first_audio": False,
        "first_audio_ms": None,
        "first_signal_kind": None,
        "playing": False,
        "sustained_progress": False,
        "progress_delta_s": 0.0,
        "effective_window_s": 0.0,
        "min_effective_window_s": round(_min_effective_window(seconds), 3),
        "progress_ratio": 0.0,
        "progress_increments": 0,
        "discontinuities": 0,
        "requests": {
            "total": 0,
            "sent": 0,
            "blocked": 0,
            "by_type": {name: 0 for name in REQUEST_TYPES},
            "preflight": 0,
            "responses": {"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, "other": 0},
            "statuses": {},
            "failed": 0,
            "cors_rejected": 0,
        },
        "policy": {
            "dns": "not_checked",
            "dns_pinned": False,
            "origin_policy": "exact_target_https",
            "exact_origin": True,
            "csp_target_only": True,
            "credentials_forbidden": True,
            "redirects_blocked": 0,
            "private_network_blocked": 0,
            "local_proxy_requests": 0,
            "csp_violations": 0,
            "local_assets": 0,
            "signed_url_forbidden_blocks": 0,
            "pinned_ip_verified": 0,
            "pinned_ip_mismatch": 0,
            "page_policy_blocks": {},
        },
        "media": {
            "ready_state": 0,
            "media_error_code": None,
            "play_rejected": False,
            "hls_supported": True,
            "hls_fatal": None,
            "hls_error_count": 0,
            "hls_has_video": None,
            "hls_audio_only": False,
            "fatal_error": False,
        },
    }

def _attempt_origin(parsed: urllib.parse.SplitResult) -> str:
    host = (parsed.hostname or "").lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = parsed.port
    if port is None or (parsed.scheme == "https" and port == 443) or (parsed.scheme == "http" and port == 80):
        return f"{parsed.scheme}://{host}"
    return f"{parsed.scheme}://{host}:{port}"


def _has_forbidden_query(raw_url: str, parsed: urllib.parse.SplitResult | None = None) -> bool:
    """Reject any query delimiter or percent-encoded question mark.

    Public anonymous media URLs are queryless. Rejecting every non-empty query
    (and encoded query delimiters) avoids relying on a key blocklist, so signed
    prefixes, renamed parameters, or percent-encoded keys cannot slip through.
    """
    if parsed is None:
        parsed = urllib.parse.urlsplit(raw_url)
    if parsed.query:
        return True
    if "?" in raw_url:
        return True
    return bool(ENCODED_QUERY_PATTERN.search(raw_url))


def _parse_target(url: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(url, str) or not url or len(url) > 4096 or url != url.strip():
        return None, "invalid_url"
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in url) or "\\" in url or "#" in url:
        return None, "invalid_url"
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError:
        return None, "invalid_url"
    if parsed.scheme.lower() != "https":
        return None, "https_required"
    if parsed.username is not None or parsed.password is not None:
        return None, "url_credentials_forbidden"
    if _has_forbidden_query(url, parsed):
        return None, "signed_url_forbidden"
    raw_host = parsed.hostname or ""
    host = raw_host.lower()
    if not host or "%" in host or host.startswith(".") or host.endswith(".") or ".." in host:
        return None, "invalid_url"
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".home.arpa")):
        return None, "private_network_target"
    try:
        origin = _attempt_origin(parsed)
    except ValueError:
        return None, "invalid_url"
    if not re.fullmatch(r"https://[A-Za-z0-9.\-:\[\]]+", origin):
        return None, "invalid_url"
    return {"url": url, "origin": origin, "host": host, "port": port or 443}, None


def _canonical_ip(raw: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip = ipaddress.ip_address(str(raw).strip().strip("[]").split("%", 1)[0])
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _ip_kind(raw: str) -> str:
    ip = _canonical_ip(raw)
    if ip is None:
        return "unknown"
    if isinstance(ip, ipaddress.IPv4Address) and ip in VIRTUAL_IP_NET:
        return "virtual"
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_unspecified
        or ip.is_reserved
    ):
        return "private"
    if not ip.is_global:
        return "non_global"
    return "public"


def _resolve_and_check(host: str, port: int) -> tuple[str | None, str | None, str | None]:
    """Resolve once and return (kind, error, pinned_public_ip).

    ``pinned_public_ip`` is returned only when every resolved address is a
    public unicast address. Chrome receives that literal through
    ``--host-resolver-rules`` so the target host is never resolved a second
    time, while TLS SNI/certificate checks and the original Host stay intact.
    """
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        kinds = [_ip_kind(str(literal))]
        addresses = [str(literal)]
    else:
        box: dict[str, Any] = {}

        def resolve() -> None:
            try:
                infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
                addresses = sorted(
                    {
                        str(item[4][0])
                        for item in infos
                        if item and len(item) > 4 and item[4] and item[4][0]
                    }
                )
                if addresses:
                    box["addresses"] = addresses
                else:
                    box["error"] = "empty"
            except OSError as exc:
                box["error"] = type(exc).__name__

        worker = threading.Thread(target=resolve, name="real-browser-dns", daemon=True)
        worker.start()
        worker.join(DNS_TIMEOUT_SECONDS)
        if worker.is_alive():
            return None, "dns_timeout", None
        if box.get("error") or not box.get("addresses"):
            return None, "dns_unavailable", None
        addresses = box["addresses"]
        kinds = [_ip_kind(address) for address in addresses]
    if "virtual" in kinds:
        return "virtual", "dns_virtual_ip", None
    if "private" in kinds:
        return "private", "dns_private_ip_blocked", None
    if "unknown" in kinds:
        return "unknown", "dns_unknown_address", None
    if "non_global" in kinds:
        return "non_global", "dns_non_global_ip", None
    if not kinds or any(kind != "public" for kind in kinds):
        return "unknown", "dns_unknown_address", None
    ordered = sorted(set(addresses))
    ipv4 = [address for address in ordered if ":" not in address]
    pinned = ipv4[0] if ipv4 else ordered[0]
    return "public", None, pinned


def _host_resolver_rules(host: str, pinned_ip: str) -> str:
    """Return Chrome host-resolver-rules that pin the target and fail closed for all other hostnames.

    The loopback harness page is an IP literal on 127.0.0.1 and must stay
    resolvable while every other hostname is denied.
    """
    return f"EXCLUDE 127.0.0.1, MAP {host} {pinned_ip}, MAP * ~NOTFOUND"


def _safe_failure_code(text: Any) -> str:
    match = re.search(r"(?:CERT|SSL|TLS|ERR)_[A-Z0-9_]{2,63}", str(text or ""))
    return match.group(0) if match else "REQUEST_FAILED"


class _Ledger:
    def __init__(self, local_origin: str, target_origin: str, root_url: str) -> None:
        self.local_origin = local_origin
        self.target_origin = target_origin
        self.root_url = root_url
        self.root_parsed = urllib.parse.urlsplit(root_url)
        self.lock = threading.Lock()
        self.frozen = False
        self.total = 0
        self.sent = 0
        self.blocked = 0
        self.by_type = {name: 0 for name in REQUEST_TYPES}
        self.preflight = 0
        self.responses = {"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, "other": 0}
        self.statuses: dict[str, int] = {}
        self.failed = 0
        self.failure_codes: dict[str, int] = {}
        self.cors_failed_ids: set[str] = set()
        self.policy_blocks: dict[str, int] = {}
        self.local_assets = 0
        self.remote_ip_verified = 0

    def freeze(self) -> None:
        with self.lock:
            self.frozen = True

    def note_local_asset(self) -> None:
        with self.lock:
            if not self.frozen:
                self.local_assets += 1

    def block(self, reason: str) -> None:
        with self.lock:
            if self.frozen:
                return
            self.blocked += 1
            self.policy_blocks[reason] = self.policy_blocks.get(reason, 0) + 1

    def note_attempt(self, url: str, method: str) -> str:
        try:
            parsed = urllib.parse.urlsplit(url)
        except ValueError:
            parsed = urllib.parse.SplitResult("", "", "", "", "")
        path = parsed.path.lower()
        is_root = parsed.netloc == self.root_parsed.netloc and parsed.path == self.root_parsed.path
        if method.upper() == "OPTIONS":
            kind = "preflight"
        elif path.endswith((".m3u8", ".m3u")):
            kind = "manifest" if is_root else "variant"
        elif path.endswith(".key") or path.rsplit("/", 1)[-1] in {"key", "enc.key"}:
            kind = "key"
        elif path.endswith((".ts", ".m4s", ".cmfv", ".cmfa")):
            kind = "segment"
        elif path.endswith((".vtt", ".srt")):
            kind = "subtitle"
        elif path.endswith((".mp4", ".webm", ".mov")):
            kind = "video"
        elif path.endswith((".mp3", ".aac", ".m4a", ".wav", ".ogg", ".flac")):
            kind = "audio"
        else:
            kind = "other"
        with self.lock:
            if not self.frozen:
                self.total += 1
                self.by_type[kind] += 1
                if kind == "preflight":
                    self.preflight += 1
        return kind

    def allow(self) -> None:
        with self.lock:
            if not self.frozen:
                self.sent += 1

    def note_pinned_ip_match(self) -> None:
        with self.lock:
            if not self.frozen:
                self.remote_ip_verified += 1

    def note_redirect(self) -> None:
        with self.lock:
            if not self.frozen:
                self.policy_blocks["redirect_blocked"] = self.policy_blocks.get("redirect_blocked", 0) + 1

    def _mark_cors(self, request_id: str) -> None:
        if ":" in request_id:
            # normalize synthetic IDs without retaining any URL component
            request_id = request_id.rsplit(":", 1)[-1] or request_id
        self.cors_failed_ids.add(request_id)

    def note_response(
        self,
        status: int,
        headers: dict[str, str],
        method: str,
        request_id: str = "",
    ) -> None:
        bucket = "2xx" if 200 <= status < 300 else "3xx" if 300 <= status < 400 else "4xx" if 400 <= status < 500 else "5xx" if 500 <= status < 600 else "other"
        cors_ok = True
        if 200 <= status < 300:
            acao = (headers.get("access-control-allow-origin") or "").strip()
            cors_ok = acao == "*" or acao.rstrip("/") == self.local_origin
        with self.lock:
            if self.frozen:
                return
            self.responses[bucket] += 1
            key = str(status)
            self.statuses[key] = self.statuses.get(key, 0) + 1
            if 300 <= status < 400 and status != 304:
                self.policy_blocks["redirect_blocked"] = self.policy_blocks.get("redirect_blocked", 0) + 1
            if 200 <= status < 300 and not cors_ok:
                self._mark_cors(request_id or f"response-{self.responses[bucket]}-{status}")

    def note_failed(
        self,
        failure: str,
        *,
        cors_error: bool = False,
        request_id: str = "",
    ) -> None:
        code = _safe_failure_code(failure)
        with self.lock:
            if self.frozen:
                return
            self.failed += 1
            self.failure_codes[code] = self.failure_codes.get(code, 0) + 1
            if cors_error:
                self._mark_cors(request_id or f"failed-{self.failed}")

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            return {
                "total": self.total,
                "sent": self.sent,
                "blocked": self.blocked,
                "by_type": dict(self.by_type),
                "preflight": self.preflight,
                "responses": dict(self.responses),
                "statuses": dict(self.statuses),
                "failed": self.failed,
                "failure_codes": dict(self.failure_codes),
                "cors_rejected": len(self.cors_failed_ids),
                "policy_blocks": dict(self.policy_blocks),
                "local_assets": self.local_assets,
                "remote_ip_verified": self.remote_ip_verified,
            }

PROBE_JS = r"""(() => {
  'use strict';
  const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
  let allowedOrigin = '';
  let kind = 'hls';
  let seconds = 8;
  let media = null;
  let hls = null;
  let timer = null;
  let stopped = false;
  let startedAt = 0;

  const state = {
    firstFrameMs: null, firstAudioMs: null, firstSignalKind: null,
    firstPresentedAt: null, playing: false, playingMs: null,
    readyState: 0, currentTime: 0, maxTime: 0, baselineTime: null,
    lastSampleCt: 0, lastSampleWall: 0, steadyDelta: 0,
    progressIncrements: 0, discontinuities: 0, sampleCount: 0,
    mediaError: null, playRejected: false, hlsSupported: true,
    hlsFatal: null, hlsErrors: [], hlsHasVideo: null,
    hlsAudioOnly: false, hlsSawAudio: false, audioOnlyCandidateAt: null,
    policyEvents: {}, cspViolations: 0, cspDirectives: {}
  };

  function safe(value) {
    const text = String(value == null ? 'unknown' : value);
    return SAFE.test(text) ? text : 'unknown';
  }
  function now() { return Math.round(performance.now() - startedAt); }
  function notePolicy(name) {
    const key = safe(name);
    state.policyEvents[key] = (state.policyEvents[key] || 0) + 1;
  }
  function noteFailure(name) {
    const key = safe(name);
    if (state.hlsErrors.length < 8) state.hlsErrors.push(key);
  }
  function makeStats() {
    const t = performance.now();
    return {
      aborted: false, loaded: 0, total: 0, retry: 0, chunkCount: 0, bwEstimate: 0,
      loading: { start: t, first: 0, end: 0 },
      parsing: { start: 0, end: 0 },
      buffering: { start: 0, first: 0, end: 0 }
    };
  }
  function currentTime() {
    return media && Number.isFinite(media.currentTime) ? media.currentTime : 0;
  }
  function markFirstFrame() {
    if (state.firstFrameMs !== null) return;
    state.firstFrameMs = now();
    state.firstSignalKind = 'video_frame';
    if (state.firstPresentedAt === null) state.firstPresentedAt = state.firstFrameMs;
    state.baselineTime = currentTime();
    state.lastSampleCt = state.baselineTime;
    state.lastSampleWall = performance.now();
  }
  function markFirstAudio(signalKind) {
    if (state.firstAudioMs !== null) return;
    state.firstAudioMs = now();
    if (state.firstSignalKind === null) state.firstSignalKind = signalKind;
    if (state.firstPresentedAt === null) state.firstPresentedAt = state.firstAudioMs;
    if (state.baselineTime === null) {
      state.baselineTime = currentTime();
      state.lastSampleCt = state.baselineTime;
      state.lastSampleWall = performance.now();
    }
  }
  function promoteAudioOnlyIfStable() {
    if (state.hlsHasVideo === true || !state.hlsSawAudio || state.hlsAudioOnly) return;
    if (state.audioOnlyCandidateAt === null) return;
    if (performance.now() - state.audioOnlyCandidateAt < 300) return;
    if (media && media.videoWidth > 0) {
      state.hlsHasVideo = true;
      state.hlsAudioOnly = false;
      return;
    }
    state.hlsHasVideo = false;
    state.hlsAudioOnly = true;
  }
  function sample() {
    if (!media) return;
    if (kind === 'hls') promoteAudioOnlyIfStable();
    const ct = currentTime();
    const wall = performance.now();
    if (ct > state.maxTime) state.maxTime = ct;
    state.currentTime = ct;
    state.readyState = media.readyState || 0;

    if (kind === 'audio') {
      if (state.firstAudioMs === null && state.playing && media.readyState >= 2 && ct > 0.02) {
        markFirstAudio('audio_progress');
      }
    } else if (kind === 'hls' && state.hlsAudioOnly && !state.hlsHasVideo) {
      if (state.firstAudioMs === null && state.playing && media.readyState >= 2 && ct > 0.02) {
        markFirstAudio('hls_audio_proxy');
      }
    }

    if (state.baselineTime !== null) {
      const dtWall = Math.max(0, (wall - state.lastSampleWall) / 1000);
      const dCt = ct - state.lastSampleCt;
      if (dCt > 0.005) {
        const jumpLimit = Math.max(0.8, dtWall * 3 + 0.25);
        if (dCt <= jumpLimit) {
          state.steadyDelta += dCt;
          state.progressIncrements += 1;
        } else {
          state.discontinuities += 1;
        }
      }
      state.lastSampleCt = ct;
      state.lastSampleWall = wall;
    }
    state.sampleCount += 1;
  }

  class GuardedLoader {
    constructor() {
      this.stats = makeStats();
      this.controller = null;
      this.aborted = false;
      this.settled = false;
    }
    destroy() {
      if (!this.settled) {
        this.aborted = true;
        if (this.controller) this.controller.abort();
      }
    }
    abort() {
      this.aborted = true;
      if (this.controller) this.controller.abort();
    }
    getResponseHeader() { return null; }
    getCacheAge() { return null; }
    load(context, config, callbacks) {
      const stats = this.stats;
      this.settled = false;
      stats.loading.start = performance.now();
      let resolved;
      try {
        resolved = new URL(context.url, location.href);
      } catch (_) {
        notePolicy('loader_invalid_url');
        callbacks.onError({ code: 0, text: 'policy_blocked' }, context, null, stats);
        return;
      }
      if (resolved.search !== '' || String(context.url || '').includes('?') ||
          String(resolved.href || '').includes('?') || /%(?:25)*3[fF]/i.test(String(context.url || '') + String(resolved.href || ''))) {
        notePolicy('signed_url_forbidden');
        callbacks.onError({ code: 0, text: 'policy_blocked' }, context, null, stats);
        return;
      }
      if (resolved.origin !== allowedOrigin || !/^https?:$/.test(resolved.protocol) ||
          resolved.username || resolved.password) {
        notePolicy('loader_origin_blocked');
        callbacks.onError({ code: 0, text: 'policy_blocked' }, context, null, stats);
        return;
      }
      const controller = new AbortController();
      this.controller = controller;
      const headers = {};
      const rangeStart = Number.isFinite(context.rangeStart) ? context.rangeStart : 0;
      if (Number.isFinite(context.rangeEnd) && context.rangeEnd > rangeStart) {
        headers.Range = `bytes=${rangeStart}-${context.rangeEnd - 1}`;
      }
      let timedOut = false;
      const limit = (config && Number.isFinite(config.timeout))
        ? Math.min(6000, Math.max(500, config.timeout)) : 6000;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, limit);
      fetch(resolved.href, {
        method: 'GET', mode: 'cors', credentials: 'omit', redirect: 'manual',
        cache: 'no-store', referrerPolicy: 'no-referrer', headers,
        signal: controller.signal
      }).then(async (response) => {
        if (this.aborted) return;
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          notePolicy('redirect_blocked');
          const error = new Error();
          error.code = 0;
          throw error;
        }
        if (!response.ok) {
          noteFailure('http_' + response.status);
          const error = new Error();
          error.code = response.status;
          throw error;
        }
        stats.loading.first = performance.now();
        const data = context.responseType === 'arraybuffer'
          ? await response.arrayBuffer() : await response.text();
        if (this.aborted) return;
        clearTimeout(timeout);
        stats.loading.end = performance.now();
        stats.loaded = data && typeof data.byteLength === 'number' ? data.byteLength : (data ? data.length : 0);
        stats.total = stats.loaded;
        stats.chunkCount = 1;
        this.settled = true;
        callbacks.onSuccess({ url: resolved.href, data, code: response.status }, stats, context, response);
      }).catch((error) => {
        clearTimeout(timeout);
        if (this.settled || (this.aborted && !timedOut)) return;
        this.settled = true;
        if (timedOut) {
          noteFailure('timeout');
          callbacks.onTimeout(stats, context, null);
          return;
        }
        const code = error && Number.isFinite(error.code) ? error.code : 0;
        if (!code) noteFailure('fetch_failed');
        callbacks.onError({ code, text: code ? 'http_' + code : 'fetch_failed' }, context, null, stats);
      });
    }
  }

  function mediaErrorCode() {
    return media && media.error && Number.isFinite(media.error.code) ? media.error.code : null;
  }
  function inspectHlsLevels() {
    if (!hls || !Array.isArray(hls.levels)) return;
    let hasVideo = false;
    let hasAudio = false;
    for (const level of hls.levels) {
      if (!level) continue;
      if (level.videoCodec || (level.width && level.width > 0) || (level.height && level.height > 0)) {
        hasVideo = true;
      }
      if (level.audioCodec) hasAudio = true;
    }
    if (hasVideo) {
      state.hlsHasVideo = true;
      state.hlsAudioOnly = false;
      state.audioOnlyCandidateAt = null;
    } else if (hasAudio && state.hlsHasVideo !== true) {
      state.hlsHasVideo = false;
      state.hlsAudioOnly = true;
      state.hlsSawAudio = true;
    }
  }
  function onBufferAppended(data) {
    const type = safe(data && data.type);
    if (type === 'video' || type === 'audiovideo') {
      state.hlsHasVideo = true;
      state.hlsAudioOnly = false;
      state.audioOnlyCandidateAt = null;
    } else if (type === 'audio' && state.hlsHasVideo !== true) {
      state.hlsSawAudio = true;
      if (state.audioOnlyCandidateAt === null) state.audioOnlyCandidateAt = performance.now();
    }
  }

  window.__startRealProbe = function (config) {
    allowedOrigin = String(config.targetOrigin || '');
    kind = config.kind;
    seconds = Number(config.seconds);
    startedAt = performance.now();
    stopped = false;
    media = document.getElementById(kind === 'audio' ? 'audio-media' : 'video-media');
    media.crossOrigin = 'anonymous';
    media.preload = 'auto';
    media.muted = false;
    media.addEventListener('playing', () => {
      if (!state.playing) {
        state.playing = true;
        state.playingMs = now();
      }
    });
    media.addEventListener('timeupdate', sample);
    media.addEventListener('error', () => {
      state.mediaError = mediaErrorCode();
    });

    if (kind !== 'audio') {
      if (typeof media.requestVideoFrameCallback === 'function') {
        const onFrame = () => {
          if (stopped) return;
          markFirstFrame();
          media.requestVideoFrameCallback(onFrame);
        };
        media.requestVideoFrameCallback(onFrame);
      } else {
        noteFailure('rVFC_unavailable');
      }
    }

    timer = setInterval(sample, 100);
    if (kind === 'hls') {
      if (!window.Hls || !window.Hls.isSupported()) {
        state.hlsSupported = false;
        noteFailure('mse_unavailable');
        return;
      }
      hls = new window.Hls({
        enableWorker: false,
        autoStartLoad: true,
        testBandwidth: false,
        startLevel: 0,
        loader: GuardedLoader,
        pLoader: GuardedLoader,
        fLoader: GuardedLoader,
        manifestLoadingTimeOut: 6000,
        manifestLoadingMaxRetry: 0,
        levelLoadingTimeOut: 6000,
        levelLoadingMaxRetry: 0,
        fragLoadingTimeOut: 6000,
        fragLoadingMaxRetry: 0,
        maxBufferLength: 10,
        backBufferLength: 0,
        lowLatencyMode: false
      });
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        inspectHlsLevels();
        const play = media.play();
        if (play && typeof play.catch === 'function') {
          play.catch(() => { state.playRejected = true; });
        }
      });
      hls.on(window.Hls.Events.LEVEL_LOADED, inspectHlsLevels);
      hls.on(window.Hls.Events.BUFFER_APPENDED, (_event, data) => onBufferAppended(data));
      hls.on(window.Hls.Events.ERROR, (_event, data) => {
        const detail = safe(data && data.details);
        if (state.hlsErrors.length < 8) state.hlsErrors.push(detail);
        if (data && data.fatal) state.hlsFatal = detail;
      });
      hls.attachMedia(media);
      hls.loadSource(config.url);
    } else {
      media.src = config.url;
      const play = media.play();
      if (play && typeof play.catch === 'function') {
        play.catch(() => { state.playRejected = true; });
      }
    }
  };

  window.__realProbeSnapshot = function () {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    sample();
    stopped = true;
    if (hls) {
      try { hls.destroy(); } catch (_) {}
      hls = null;
    }
    const elapsedMs = now();
    const firstFrame = state.firstFrameMs !== null;
    const firstAudio = state.firstAudioMs !== null;
    const presented = firstFrame || firstAudio;
    const effectiveWindow = presented && state.firstPresentedAt !== null
      ? Math.max(0, (elapsedMs - state.firstPresentedAt) / 1000) : 0;
    return {
      kind,
      first_frame: firstFrame,
      first_frame_ms: state.firstFrameMs,
      first_audio: firstAudio,
      first_audio_ms: state.firstAudioMs,
      first_signal_kind: state.firstSignalKind,
      first_presented: presented,
      playing: state.playing,
      playing_ms: state.playingMs,
      sustained_progress: false,
      steady_delta_s: Number(state.steadyDelta.toFixed(3)),
      progress_delta_s: Number(state.steadyDelta.toFixed(3)),
      effective_window_s: Number(effectiveWindow.toFixed(3)),
      progress_increments: state.progressIncrements,
      discontinuities: state.discontinuities,
      sample_count: state.sampleCount,
      ready_state: state.readyState,
      media_error_code: state.mediaError,
      play_rejected: state.playRejected,
      hls_supported: state.hlsSupported,
      hls_fatal: state.hlsFatal,
      hls_error_count: state.hlsErrors.length,
      hls_errors: state.hlsErrors.slice(0, 8),
      hls_has_video: state.hlsHasVideo,
      hls_audio_only: state.hlsAudioOnly,
      fatal_error: state.mediaError !== null || state.hlsFatal !== null || !state.hlsSupported,
      policy_events: state.policyEvents,
      csp_violations: state.cspViolations,
      csp_directives: state.cspDirectives
    };
  };
})();
"""

def _csp(origin: str) -> str:
    return (
        "default-src 'none'; script-src 'self'; "
        f"connect-src {origin}; media-src {origin} blob:; img-src data:; "
        "style-src 'none'; font-src 'none'; worker-src 'none'; "
        "frame-src 'none'; object-src 'none'; base-uri 'none'; "
        "form-action 'none'; frame-ancestors 'none'"
    )


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        harness: _LocalHarness = self.server.harness  # type: ignore[attr-defined]
        path = urllib.parse.urlsplit(self.path).path
        if path == "/":
            body, content_type = harness.html, "text/html; charset=utf-8"
        elif path == "/probe.js":
            body, content_type = harness.probe_js, "text/javascript; charset=utf-8"
        elif path == "/hls.min.js":
            body, content_type = harness.hls_js, "text/javascript; charset=utf-8"
        else:
            self.send_response(404)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", harness.csp)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format: str, *args: Any) -> None:
        return


class _HarnessServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _LocalHarness:
    def __init__(self, html: bytes, probe_js: bytes, hls_js: bytes, csp: str) -> None:
        self.html = html
        self.probe_js = probe_js
        self.hls_js = hls_js
        self.csp = csp
        self.server: _HarnessServer | None = None
        self.origin = ""

    def start(self) -> None:
        server = _HarnessServer(("127.0.0.1", 0), _Handler)
        server.harness = self  # type: ignore[attr-defined]
        self.server = server
        self.origin = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def stop(self) -> None:
        if self.server is None:
            return
        self.server.shutdown()
        self.server.server_close()
        self.server = None


def _chrome_executable() -> str | None:
    env = os.environ.get("REAL_BROWSER_CHROME", "").strip()
    candidates = [env] if env else []
    candidates += [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/opt/google/chrome/chrome",
    ]
    for candidate in candidates:
        path = Path(candidate)
        if path.is_file() and "chrome" in path.name.lower():
            return str(path)
    return None


def _has_credential_header(headers: Any) -> bool:
    if not isinstance(headers, dict):
        return False
    return any(
        str(key).lower() in CREDENTIAL_HEADERS and str(value).strip() != ""
        for key, value in headers.items()
    )


def _classify_cdp_request(
    url: str,
    method: str,
    headers: Any,
    *,
    target_origin: str,
    local_origin: str,
    redirected: bool = False,
) -> tuple[str, str | None]:
    """Return (class, block_reason) for a CDP request-stage URL.

    Classes: ``local_asset`` (allowed harness file), ``local_blocked`` (any
    other loopback request, including a query-bearing harness URL), or
    ``media`` (external request; allowed only when block_reason is None).
    """
    try:
        parsed = urllib.parse.urlsplit(url)
        origin = _attempt_origin(parsed)
    except Exception:
        return "media", "unapproved_origin"
    if _has_forbidden_query(url, parsed):
        if origin == local_origin:
            return "local_blocked", "signed_url_forbidden"
        return "media", "signed_url_forbidden"
    if origin == local_origin:
        if method in {"GET", "HEAD"} and parsed.path in LOCAL_PATHS:
            return "local_asset", None
        return "local_blocked", "local_proxy_blocked"
    if redirected:
        return "media", "redirect_blocked"
    if parsed.scheme not in {"http", "https"}:
        return "media", "protocol_blocked"
    if parsed.username is not None or parsed.password is not None:
        return "media", "credentials_forbidden"
    if _has_credential_header(headers):
        return "media", "credentials_forbidden"
    if origin != target_origin:
        return "media", "unapproved_origin"
    if method not in {"GET", "OPTIONS"}:
        return "media", "method_blocked"
    return "media", None


def _sustained_progress(snapshot: dict[str, Any], seconds: float | None = None) -> bool:
    """Accept only stable playback covering >=60% of the whole observation.

    Both the effective window after first frame/audio and the steady media-time
    delta must be >=60% of the requested observation interval. Fatal playback
    errors always reject. This prevents a 30-second probe from passing on only
    the final one second of playback.
    """
    if not (snapshot.get("first_frame") or snapshot.get("first_audio")):
        return False
    if (
        snapshot.get("fatal_error")
        or snapshot.get("hls_fatal") is not None
        or snapshot.get("media_error_code") is not None
        or snapshot.get("hls_supported") is False
    ):
        return False
    effective = float(snapshot.get("effective_window_s") or 0.0)
    steady = float(snapshot.get("steady_delta_s") or 0.0)
    increments = int(snapshot.get("progress_increments") or 0)
    if effective <= 0.0 or increments < 2:
        return False
    if seconds is not None:
        total = float(seconds)
        if total <= 0.0:
            return False
        required = total * SUSTAINED_PROGRESS_RATIO
        if effective < required or steady < required:
            return False
    elif steady < effective * SUSTAINED_PROGRESS_RATIO:
        return False
    return True


def _decide_status(
    snapshot: dict[str, Any],
    ledger: dict[str, Any],
    seconds: float,
    elapsed: float,
) -> tuple[str, str]:
    blocks = ledger["policy_blocks"]
    priority = (
        ("redirect_blocked", "redirect_blocked"),
        ("signed_url_forbidden", "signed_url_forbidden"),
        ("pinned_ip_mismatch", "pinned_ip_mismatch"),
        ("credentials_forbidden", "credentials_forbidden"),
        ("private_network_blocked", "private_network_target"),
        ("local_proxy_blocked", "local_proxy_blocked"),
        ("unapproved_origin", "unapproved_origin"),
        ("protocol_blocked", "protocol_blocked"),
        ("method_blocked", "method_blocked"),
    )
    for key, reason in priority:
        if blocks.get(key):
            return "policy_blocked", reason
    page_blocks = snapshot.get("policy_events") or {}
    if page_blocks.get("signed_url_forbidden"):
        return "policy_blocked", "signed_url_forbidden"
    if page_blocks.get("redirect_blocked"):
        return "policy_blocked", "redirect_blocked"
    if page_blocks.get("loader_origin_blocked") or page_blocks.get("loader_invalid_url"):
        return "policy_blocked", "unapproved_origin"
    if snapshot.get("csp_violations"):
        return "policy_blocked", "csp_origin_blocked"
    if ledger["cors_rejected"]:
        return "not_playable", "cors_unavailable"
    failure_codes = list(ledger["failure_codes"].keys())
    if any("CERT" in code or code.startswith(("SSL_", "TLS_")) for code in failure_codes):
        return "not_playable", "tls_invalid"
    statuses = [int(code) for code in ledger["statuses"] if code.isdigit()]
    if 401 in statuses or 403 in statuses:
        return "not_playable", "origin_auth_failed"
    if 404 in statuses:
        return "not_playable", "http_not_found"
    if 429 in statuses:
        return "not_playable", "http_rate_limited"
    if any(500 <= status < 600 for status in statuses):
        return "not_playable", "origin_unavailable"
    if any(400 <= status < 500 for status in statuses):
        return "not_playable", "http_client_error"
    if not snapshot.get("hls_supported", True):
        return "not_playable", "mse_unavailable"
    media_error = snapshot.get("media_error_code")
    hls_fatal = snapshot.get("hls_fatal")
    fatal_error = bool(snapshot.get("fatal_error") or media_error is not None or hls_fatal)
    if fatal_error:
        if media_error == 2:
            if sum(ledger["responses"].values()) == 0:
                return "network_untested", "no_http_response"
            return "not_playable", "media_network_error"
        if media_error in (3, 4) or hls_fatal:
            return "not_playable", "decode_or_unsupported_media"
        return "not_playable", "fatal_playback_error"
    first_presented = bool(snapshot.get("first_frame") or snapshot.get("first_audio"))
    if first_presented:
        effective = float(snapshot.get("effective_window_s") or 0.0)
        if effective < _min_effective_window(seconds):
            return "partial", "insufficient_observation_window"
        if not _sustained_progress(snapshot, seconds):
            return "partial", "no_sustained_progress"
        if int(ledger.get("sent") or 0) <= 0:
            return "partial", "no_sent_requests"
        return "ok", "playback_sustained"
    if snapshot.get("playing"):
        return "partial", "playing_without_first_frame"
    if ledger["total"] == 0:
        return "not_playable", "no_media_requests"
    if sum(ledger["responses"].values()) == 0:
        if elapsed >= seconds - 0.2:
            return "network_untested", "timeout_no_response"
        return "network_untested", "request_failed"
    return "not_playable", "timeout_no_playback"


def _run_probe(
    url: str,
    kind: str,
    seconds: float,
    target_origin: str,
    pinned_ip: str | None = None,
) -> dict[str, Any]:
    base = _base_result(kind, seconds, "environment_unavailable", "probe_incomplete")
    result_started = time.monotonic()
    target_parsed = urllib.parse.urlsplit(url)
    target_host = (target_parsed.hostname or "").lower()
    if not target_host or target_host.endswith(".") or "." == target_host[:1] or ".." in target_host:
        base["status"] = "invalid_input"
        base["reason"] = "invalid_url"
        return base
    if pinned_ip is None:
        dns_kind, dns_error, pinned_ip = _resolve_and_check(target_host, target_parsed.port or 443)
        if dns_error or not pinned_ip:
            base["status"] = "policy_blocked" if dns_kind in {"private", "non_global"} else "network_untested"
            base["reason"] = dns_error or "dns_unavailable"
            base["policy"]["dns"] = dns_kind or "unavailable"
            return base
    if _ip_kind(pinned_ip) != "public":
        base["status"] = "policy_blocked"
        base["reason"] = "dns_non_public_pinned_ip"
        base["policy"]["dns"] = "non_public"
        return base
    base["policy"]["dns_pinned"] = True
    resolver_rules = _host_resolver_rules(target_host, pinned_ip)
    hls_path = Path(__file__).resolve().parents[2] / "node_modules/hls.js/dist/hls.min.js"
    try:
        hls_js = hls_path.read_bytes()
        html = (
            "<!doctype html><html><head><meta charset=\"utf-8\">"
            "<meta name=\"referrer\" content=\"no-referrer\">"
            "<link rel=\"icon\" href=\"data:,\">"
            "<title>MyTV direct probe</title></head><body>"
            "<video id=\"video-media\" width=\"16\" height=\"16\" playsinline preload=\"auto\"></video>"
            "<audio id=\"audio-media\" preload=\"auto\"></audio>"
            "<script src=\"/hls.min.js\"></script><script src=\"/probe.js\"></script>"
            "</body></html>"
        ).encode("utf-8")
    except OSError:
        base["reason"] = "hlsjs_missing"
        return base
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        base["reason"] = "playwright_missing"
        return base

    harness = _LocalHarness(html, PROBE_JS.encode("utf-8"), hls_js, _csp(target_origin))
    try:
        harness.start()
    except OSError:
        base["reason"] = "local_harness_bind_failed"
        return base
    local_origin = harness.origin
    ledger = _Ledger(local_origin, target_origin, url)
    snapshot: dict[str, Any] | None = None
    browser = None
    context = None
    try:
        with sync_playwright() as playwright:
            try:
                executable = _chrome_executable()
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
                        f"--host-resolver-rules={resolver_rules}",
                        "--disable-extensions",
                        "--disable-domain-reliability",
                        "--disable-features=OptimizationHints,MediaRouter,Translate",
                    ],
                }
                if executable:
                    launch_args["executable_path"] = executable
                else:
                    launch_args["channel"] = "chrome"
                browser = playwright.chromium.launch(**launch_args)
            except Exception:
                base["reason"] = "chrome_unavailable"
                return base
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
            cdp = context.new_cdp_session(page)
            target_network_ids: set[str] = set()
            network_methods: dict[str, str] = {}

            def paused(event: dict[str, Any]) -> None:
                request = event.get("request") or {}
                request_url = str(request.get("url") or "")
                method = str(request.get("method") or "GET").upper()
                request_id = event.get("requestId")
                if not request_id:
                    return
                if "responseStatusCode" in event:
                    try:
                        status = int(event.get("responseStatusCode") or 0)
                        if 300 <= status < 400 and status != 304:
                            ledger.note_redirect()
                    except Exception:
                        pass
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
                classification, reason = _classify_cdp_request(
                    request_url,
                    method,
                    request.get("headers"),
                    target_origin=target_origin,
                    local_origin=local_origin,
                    redirected=bool(event.get("redirectedRequestId")),
                )
                if classification == "local_asset":
                    ledger.note_local_asset()
                    try:
                        cdp.send("Fetch.continueRequest", {"requestId": request_id})
                    except Exception:
                        pass
                    return
                if classification == "local_blocked":
                    ledger.block(reason or "local_proxy_blocked")
                    try:
                        cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                    except Exception:
                        pass
                    return
                ledger.note_attempt(request_url, method)
                if reason:
                    ledger.block(reason)
                    try:
                        cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                    except Exception:
                        pass
                else:
                    ledger.allow()
                    try:
                        cdp.send("Fetch.continueRequest", {"requestId": request_id})
                    except Exception:
                        pass

            def on_request_will_be_sent(event: dict[str, Any]) -> None:
                request_id = str(event.get("requestId") or "")
                request = event.get("request") or {}
                redirect_response = event.get("redirectResponse")
                if isinstance(redirect_response, dict):
                    try:
                        redirect_url = str(redirect_response.get("url") or "")
                        if _attempt_origin(urllib.parse.urlsplit(redirect_url)) == target_origin:
                            ledger.note_redirect()
                    except Exception:
                        pass
                try:
                    parsed = urllib.parse.urlsplit(str(request.get("url") or ""))
                    if _attempt_origin(parsed) == target_origin:
                        target_network_ids.add(request_id)
                        network_methods[request_id] = str(request.get("method") or "GET").upper()
                except Exception:
                    return

            def on_network_response(event: dict[str, Any]) -> None:
                request_id = str(event.get("requestId") or "")
                if request_id not in target_network_ids:
                    return
                response = event.get("response") or {}
                headers = {
                    str(key).lower(): str(value)
                    for key, value in (response.get("headers") or {}).items()
                }
                try:
                    status = int(response.get("status") or 0)
                except (TypeError, ValueError):
                    status = 0
                remote_ip = str(response.get("remoteIPAddress") or "").strip()
                if remote_ip:
                    remote_addr = _canonical_ip(remote_ip)
                    pinned_addr = _canonical_ip(pinned_ip)
                    if remote_addr is not None and remote_addr == pinned_addr:
                        ledger.note_pinned_ip_match()
                    else:
                        ledger.block("pinned_ip_mismatch")
                ledger.note_response(status, headers, network_methods.get(request_id, "GET"), request_id)

            def on_loading_failed(event: dict[str, Any]) -> None:
                request_id = str(event.get("requestId") or "")
                if request_id not in target_network_ids:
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
            page.goto(local_origin + "/", wait_until="domcontentloaded", timeout=10000)
            base["page_origin_type"] = "loopback_ephemeral_http"
            page.evaluate(
                "(cfg) => window.__startRealProbe(cfg)",
                {"url": url, "kind": kind, "targetOrigin": target_origin, "seconds": seconds},
            )
            page.wait_for_timeout(int(round(seconds * 1000)))
            ledger.freeze()
            snapshot = page.evaluate("window.__realProbeSnapshot()")
    except Exception:
        base["reason"] = "probe_incomplete"
        if snapshot is None:
            return base
    finally:
        ledger.freeze()
        if context is not None:
            try:
                context.close()
            except Exception:
                pass
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        harness.stop()

    if snapshot is None:
        return base
    elapsed = time.monotonic() - result_started
    ledger_data = ledger.snapshot()
    status, reason = _decide_status(snapshot, ledger_data, seconds, elapsed)
    steady_delta = float(snapshot.get("steady_delta_s") or 0.0)
    effective_window = float(snapshot.get("effective_window_s") or 0.0)
    progress_ratio = round(steady_delta / effective_window, 3) if effective_window > 0 else 0.0
    page_policy_events = {
        str(key): int(value)
        for key, value in (snapshot.get("policy_events") or {}).items()
        if re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", str(key))
    }
    base.update(
        {
            "status": status,
            "reason": reason,
            "page_origin_type": "loopback_ephemeral_http",
            "elapsed_s": round(elapsed, 3),
            "first_frame": bool(snapshot.get("first_frame")),
            "first_frame_ms": snapshot.get("first_frame_ms"),
            "first_audio": bool(snapshot.get("first_audio")),
            "first_audio_ms": snapshot.get("first_audio_ms"),
            "first_signal_kind": snapshot.get("first_signal_kind"),
            "playing": bool(snapshot.get("playing")),
            "sustained_progress": _sustained_progress(snapshot, seconds),
            "progress_delta_s": round(steady_delta, 3),
            "effective_window_s": round(effective_window, 3),
            "progress_ratio": progress_ratio,
            "progress_increments": int(snapshot.get("progress_increments") or 0),
            "discontinuities": int(snapshot.get("discontinuities") or 0),
            "requests": {
                "total": ledger_data["total"],
                "sent": ledger_data["sent"],
                "blocked": ledger_data["blocked"],
                "by_type": ledger_data["by_type"],
                "preflight": ledger_data["preflight"],
                "responses": ledger_data["responses"],
                "statuses": ledger_data["statuses"],
                "failed": ledger_data["failed"],
                "cors_rejected": ledger_data["cors_rejected"],
            },
            "policy": {
                **base["policy"],
                "dns": base["policy"]["dns"],
                "dns_pinned": bool(base["policy"].get("dns_pinned")),
                "redirects_blocked": ledger_data["policy_blocks"].get("redirect_blocked", 0)
                + page_policy_events.get("redirect_blocked", 0),
                "private_network_blocked": ledger_data["policy_blocks"].get("private_network_blocked", 0),
                "local_proxy_requests": ledger_data["policy_blocks"].get("local_proxy_blocked", 0),
                "signed_url_forbidden_blocks": ledger_data["policy_blocks"].get("signed_url_forbidden", 0)
                + page_policy_events.get("signed_url_forbidden", 0),
                "pinned_ip_verified": ledger_data.get("remote_ip_verified", 0),
                "pinned_ip_mismatch": ledger_data["policy_blocks"].get("pinned_ip_mismatch", 0),
                "csp_violations": int(snapshot.get("csp_violations") or 0),
                "local_assets": ledger_data["local_assets"],
                "page_policy_blocks": page_policy_events,
            },
            "media": {
                "ready_state": int(snapshot.get("ready_state") or 0),
                "media_error_code": snapshot.get("media_error_code"),
                "play_rejected": bool(snapshot.get("play_rejected")),
                "hls_supported": bool(snapshot.get("hls_supported", True)),
                "hls_fatal": snapshot.get("hls_fatal"),
                "hls_error_count": int(snapshot.get("hls_error_count") or 0),
                "hls_has_video": snapshot.get("hls_has_video"),
                "hls_audio_only": bool(snapshot.get("hls_audio_only")),
                "fatal_error": bool(snapshot.get("fatal_error")),
            },
        }
    )
    return base

def probe(url: str, kind: str = "hls", seconds: float = 8) -> dict[str, Any]:
    """Probe one public anonymous HTTPS media URL in an isolated real Chrome.

    Args:
        url: Exact HTTPS target; no credentials, query string or encoded query.
        kind: ``"hls"``, ``"audio"``, or ``"video"``.
        seconds: Observation window, default 8 seconds (1..30 inclusive).

    Returns:
        A sanitized dict; see module docstring for the uniform status taxonomy.
    """
    try:
        duration = float(seconds)
    except (TypeError, ValueError):
        return _base_result(kind, 0.0, "invalid_input", "invalid_duration")
    if not (duration == duration) or duration < 1.0 or duration > MAX_SECONDS:
        return _base_result(kind, 0.0, "invalid_input", "invalid_duration")
    if kind not in KINDS:
        return _base_result(kind, duration, "invalid_input", "invalid_kind")
    target, error = _parse_target(url)
    if error:
        status = "invalid_input" if error == "invalid_url" else "policy_blocked"
        return _base_result(kind, duration, status, error)
    assert target is not None
    dns_kind, dns_error, pinned_ip = _resolve_and_check(target["host"], target["port"])
    if dns_error or not pinned_ip:
        if dns_kind in {"private", "non_global"}:
            result = _base_result(kind, duration, "policy_blocked", dns_error or "dns_unavailable")
            result["policy"]["dns"] = "private_ip" if dns_kind == "private" else "non_global_ip"
        elif dns_kind == "virtual":
            result = _base_result(kind, duration, "network_untested", dns_error or "dns_virtual_ip")
            result["policy"]["dns"] = "virtual_ip"
        else:
            result = _base_result(kind, duration, "network_untested", dns_error or "dns_unavailable")
            result["policy"]["dns"] = dns_kind or "unavailable"
        return result
    result = _run_probe(target["url"], kind, duration, target["origin"], pinned_ip)
    if isinstance(result.get("policy"), dict):
        result["policy"]["dns"] = dns_kind or "public"
        result["policy"]["dns_pinned"] = bool(result["policy"].get("dns_pinned", False))
    return result
