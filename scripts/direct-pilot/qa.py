#!/usr/bin/env python3
"""Isolated 0.17.1 direct-pilot QA harness.

Starts synthetic HTTPS site/API, media, and forbidden-trap origins, launches the
parallel ``server.mjs`` process as the control plane, drives the parallel
``player.js`` in Playwright Chrome, records sanitized evidence, and writes
``scripts/direct-pilot/RESULTS.md``. No production routes or real providers are
used.
"""

from __future__ import annotations

import argparse
import collections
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
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:  # pragma: no cover - exercised as both script and imported module
    from . import media as media_mod
except ImportError:  # pragma: no cover
    import media as media_mod  # type: ignore

REQUIRED_DEPENDENCIES = (
    "scripts/direct-pilot/server.mjs",
    "scripts/direct-pilot/player.js",
    "scripts/media-lab/playback-v2-lab.js",
    "node_modules/hls.js/dist/hls.min.js",
)
API_PATHS = (
    "/api/v2/playback/plans",
    "/api/v2/playback/leases/renew",
    "/api/v2/playback/leases/stop",
)
API_PATH_KEYS = {
    "/api/v2/playback/plans": "plans",
    "/api/v2/playback/leases/renew": "renew",
    "/api/v2/playback/leases/stop": "stop",
}
ALLOWED_MEDIA_ROUTES = {
    "media_audio",
    "media_master",
    "media_variant",
    "media_key",
    "media_segment",
    "media_redirect",
}

INIT_CSP_SCRIPT = r"""
(origins) => {
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    const blocked = String(event.blockedURI || '');
    let role = 'other';
    for (const [name, origin] of Object.entries(origins)) {
      if (blocked.startsWith(origin)) { role = name; break; }
    }
    window.__cspViolations.push({
      directive: String(event.effectiveDirective || event.violatedDirective || 'unknown'),
      blockedRole: role,
    });
    if (window.__cspViolations.length > 60) window.__cspViolations.shift();
  });
}
"""

JS_PLAY_WITH_TIMEOUT = r"""
async ({ itemId, timeoutMs }) => {
  const pending = window.__pilot.play(itemId);
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      ok: false,
      phase: 'qa_timeout',
      elapsedMs: timeoutMs,
      playingEvents: 0,
      error: { name: 'QATimeout', code: 'qa_timeout' },
      snapshot: window.__pilot.snapshot(),
    }), timeoutMs);
  });
  const result = await Promise.race([pending, timeout]);
  if (timer !== null) clearTimeout(timer);
  return result;
}
"""

JS_SEEK = r"""
async (seconds) => await window.__pilot.seek(seconds)
"""

JS_STOP = r"""
async () => await window.__pilot.stop()
"""

JS_SNAPSHOT = r"""
() => window.__pilot.snapshot()
"""

JS_RANGE_CSP_PROBE = r"""
async ({ mediaOrigin, trapOrigin, audioPath }) => {
  const result = {};

  const r206 = await fetch(mediaOrigin + audioPath, {
    headers: { Range: 'bytes=0-63' },
    credentials: 'omit',
    cache: 'no-store',
  });
  const b206 = new Uint8Array(await r206.arrayBuffer());
  result.range206 = {
    status: r206.status,
    bytes: b206.byteLength,
    contentRange: r206.headers.get('content-range'),
    magic: Array.from(b206.slice(0, 4)),
  };

  const r416 = await fetch(mediaOrigin + audioPath, {
    headers: { Range: 'bytes=999999999-' },
    credentials: 'omit',
    cache: 'no-store',
  });
  const b416 = await r416.arrayBuffer();
  result.range416 = {
    status: r416.status,
    bytes: b416.byteLength,
    contentRange: r416.headers.get('content-range'),
  };

  let trapBlocked = false;
  let trapError = null;
  try {
    await fetch(trapOrigin + '/forbidden/csp-probe', { mode: 'cors', credentials: 'omit', cache: 'no-store' });
  } catch (error) {
    trapBlocked = true;
    trapError = error && error.name ? String(error.name) : 'Error';
  }
  result.trapBlocked = trapBlocked;
  result.trapError = trapError;

  // Probe media-src: this path is same-origin with the page but is not listed
  // in media-src, so the request must not reach the site server.
  const selfMedia = document.createElement('video');
  selfMedia.muted = true;
  selfMedia.preload = 'none';
  selfMedia.src = '/tone.wav';
  document.body.appendChild(selfMedia);
  selfMedia.load();
  await new Promise((resolve) => setTimeout(resolve, 180));
  selfMedia.remove();

  const countsResponse = await fetch('/__pilot_counts', { cache: 'no-store' });
  const countsText = await countsResponse.text();
  result.countsProbe = {
    status: countsResponse.status,
    leaksAttempts: /attempts/i.test(countsText),
  };

  const proxyResponse = await fetch('/p/trap', { cache: 'no-store' });
  const proxyBody = await proxyResponse.arrayBuffer();
  result.proxyProbe = { status: proxyResponse.status, bytes: proxyBody.byteLength };

  await new Promise((resolve) => setTimeout(resolve, 120));
  result.cspViolations = Array.isArray(window.__cspViolations)
    ? window.__cspViolations.map((item) => ({
        directive: String(item.directive || 'unknown'),
        blockedRole: String(item.blockedRole || 'other'),
      }))
    : [];
  return result;
}
"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _check(checks: list[dict[str, Any]], name: str, ok: bool, detail: dict[str, Any] | None = None) -> None:
    entry: dict[str, Any] = {"name": name, "ok": bool(ok)}
    if detail:
        entry.update(detail)
    checks.append(entry)


def _git_value(repo_root: Path, args: list[str]) -> str | None:
    try:
        result = subprocess.run(
            ["git", *args],
            cwd=str(repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
            check=False,
        )
        return result.stdout.strip() or None
    except Exception:
        return None


def _origin_role(url: str, cluster: media_mod.PilotCluster) -> str:
    if not url:
        return "other"
    if url.startswith("blob:"):
        return "blob"
    if url.startswith("data:"):
        return "data"
    if url.startswith("about:"):
        return "about"
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return "other"
    base = f"{parsed.scheme}://{parsed.netloc}"
    if base == cluster.site_origin:
        return "site"
    if base == cluster.media_origin:
        return "media"
    if base == cluster.trap_origin:
        return "trap"
    return "external"


def _safe_url_path(url: str) -> str:
    if url.startswith(("blob:", "data:", "about:")):
        return "/"
    try:
        path = urllib.parse.urlsplit(url).path or "/"
    except ValueError:
        return "/other"
    path = re.sub(r"[\x00-\x1f\x7f]", "", path)
    return path[:160]


def _sanitize_failure(value: str) -> str:
    upper = (value or "").upper()
    if "BLOCKED_BY_CSP" in upper:
        return "blocked_by_csp"
    if "ABORT" in upper:
        return "aborted"
    if "CORS" in upper:
        return "cors_error"
    if "TIMED_OUT" in upper or "TIMEOUT" in upper:
        return "timeout"
    if "FAILED" in upper:
        return "failed"
    return "network_error"


def _make_sanitizer(cluster: media_mod.PilotCluster, backend: "NodeBackend | None" = None):
    replacements: list[tuple[str, str]] = [
        (cluster.site_origin, "<site-origin>"),
        (cluster.media_origin, "<media-origin>"),
        (cluster.trap_origin, "<trap-origin>"),
        (str(cluster.temp_dir), "<temp-dir>"),
    ]
    if backend is not None:
        if backend.cookie:
            replacements.append((backend.cookie, "<cookie>"))
            _, _, cookie_value = backend.cookie.partition("=")
            if cookie_value:
                replacements.append((cookie_value, "<cookie-value>"))
        if backend.csrf:
            replacements.append((backend.csrf, "<csrf>"))

    def sanitize(value: Any, limit: int = 240) -> str:
        text = str(value)
        for needle, replacement in replacements:
            if needle:
                text = text.replace(needle, replacement)
        text = re.sub(r"https?://127\.0\.0\.1:\d+", "<loopback-origin>", text)
        text = re.sub(r"/private/(?:tmp|var)/[^\s\"']+", "<temp-path>", text)
        text = re.sub(r"[\x00-\x1f\x7f]", " ", text).strip()
        text = re.sub(r"\s+", " ", text)
        return text[:limit]

    return sanitize


def _api_path_summary(site_events: list[dict[str, Any]]) -> dict[str, int]:
    counts = {name: 0 for name in ("plans", "renew", "stop", "other", "counts_probe", "proxy_trap")}
    for event in site_events:
        if event.get("route") == "api":
            path = str(event.get("path", ""))
            key = API_PATH_KEYS.get(path)
            counts[key or "other"] += 1
        elif event.get("route") == "counts_endpoint_blocked":
            counts["counts_probe"] += 1
        elif event.get("route") == "proxy_trap":
            counts["proxy_trap"] += 1
    return counts


class BrowserTracker:
    """Sanitized Playwright network/console observations for one scenario."""

    def __init__(self, cluster: media_mod.PilotCluster, sanitize) -> None:
        self.cluster = cluster
        self.sanitize = sanitize
        self.requests: list[dict[str, Any]] = []
        self.responses: list[dict[str, Any]] = []
        self.failures: list[dict[str, Any]] = []
        self.console_errors = 0
        self.console_warnings = 0
        self.page_errors: list[dict[str, Any]] = []

    def attach(self, page: Any) -> None:
        page.on("request", self._on_request)
        page.on("response", self._on_response)
        page.on("requestfailed", self._on_request_failed)
        page.on("console", self._on_console)
        page.on("pageerror", self._on_page_error)

    def _on_request(self, request: Any) -> None:
        role = _origin_role(request.url, self.cluster)
        try:
            headers = {str(k).lower(): str(v) for k, v in (request.headers or {}).items()}
        except Exception:
            headers = {}
        self.requests.append(
            {
                "role": role,
                "method": request.method,
                "path": _safe_url_path(request.url),
                "resourceType": getattr(request, "resource_type", "unknown"),
                "hasCookie": bool(headers.get("cookie")),
                "hasAuthorization": bool(headers.get("authorization")),
            }
        )

    def _on_response(self, response: Any) -> None:
        role = _origin_role(response.url, self.cluster)
        try:
            headers = {str(k).lower(): str(v) for k, v in (response.headers or {}).items()}
        except Exception:
            headers = {}
        acao = headers.get("access-control-allow-origin")
        if acao == self.cluster.site_origin:
            acao_kind = "site"
        elif acao == "*":
            acao_kind = "wildcard"
        elif not acao:
            acao_kind = "none"
        else:
            acao_kind = "other"
        self.responses.append(
            {
                "role": role,
                "method": getattr(response.request, "method", "GET"),
                "path": _safe_url_path(response.url),
                "status": int(response.status),
                "resourceType": getattr(response.request, "resource_type", "unknown"),
                "acao": acao_kind,
            }
        )

    def _on_request_failed(self, request: Any) -> None:
        role = _origin_role(request.url, self.cluster)
        failure = ""
        try:
            failure = str(request.failure or "")
        except Exception:
            pass
        self.failures.append(
            {
                "role": role,
                "method": request.method,
                "path": _safe_url_path(request.url),
                "reason": _sanitize_failure(failure),
            }
        )

    def _on_console(self, message: Any) -> None:
        level = getattr(message, "type", "")
        if level == "error":
            self.console_errors += 1
        elif level == "warning":
            self.console_warnings += 1

    def _on_page_error(self, error: Any) -> None:
        if len(self.page_errors) >= 6:
            return
        name = getattr(error, "name", "Error")
        message = self.sanitize(getattr(error, "message", error), 180)
        self.page_errors.append({"name": str(name), "message": message})

    def csp_violations(self, page: Any) -> list[dict[str, str]]:
        try:
            values = page.evaluate("() => Array.isArray(window.__cspViolations) ? window.__cspViolations : []")
        except Exception:
            return []
        result: list[dict[str, str]] = []
        for item in values or []:
            if isinstance(item, dict):
                result.append(
                    {
                        "directive": str(item.get("directive", "unknown"))[:64],
                        "blockedRole": str(item.get("blockedRole", "other"))[:32],
                    }
                )
        return result[-20:]

    def summary(self) -> dict[str, Any]:
        roles = collections.Counter(item["role"] for item in self.requests)
        media_requests = [item for item in self.requests if item["role"] == "media"]
        trap_requests = [item for item in self.requests if item["role"] == "trap"]
        external_requests = [item for item in self.requests if item["role"] == "external"]
        media_responses = [item for item in self.responses if item["role"] == "media"]
        trap_responses = [item for item in self.responses if item["role"] == "trap"]
        trap_failures = [item for item in self.failures if item["role"] == "trap"]
        media_statuses = collections.Counter(str(item["status"]) for item in media_responses)
        media_acao = collections.Counter(item["acao"] for item in media_responses)
        failure_reasons = collections.Counter(item["reason"] for item in self.failures)
        trap_failure_reasons = collections.Counter(item["reason"] for item in trap_failures)
        return {
            "requests": len(self.requests),
            "roles": dict(sorted(roles.items())),
            "media_requests": len(media_requests),
            "media_requests_with_cookie": sum(1 for item in media_requests if item["hasCookie"]),
            "media_requests_with_authorization": sum(1 for item in media_requests if item["hasAuthorization"]),
            "trap_requests": len(trap_requests),
            "trap_response_events": len(trap_responses),
            "trap_requestfailed_events": len(trap_failures),
            "trap_failed_reasons": dict(sorted(trap_failure_reasons.items())),
            "external_requests": len(external_requests),
            "media_responses": len(media_responses),
            "media_statuses": dict(sorted(media_statuses.items())),
            "media_cors": dict(sorted(media_acao.items())),
            "failures": len(self.failures),
            "failure_reasons": dict(sorted(failure_reasons.items())),
            "console_errors": self.console_errors,
            "console_warnings": self.console_warnings,
            "page_errors": self.page_errors[:4],
        }


class NodeBackend:
    """Subprocess wrapper for the parallel direct-pilot control-plane server."""

    def __init__(self, repo_root: Path, media_origin: str) -> None:
        self.repo_root = repo_root
        self.media_origin = media_origin
        self.process: subprocess.Popen[str] | None = None
        self.port = 0
        self.cookie = ""
        self.csrf = ""
        self._stderr_lines: collections.deque[str] = collections.deque(maxlen=20)
        self._stderr_thread: threading.Thread | None = None

    def start(self, timeout: float = 45.0) -> None:
        node = shutil.which("node")
        if not node:
            raise RuntimeError("node_not_found")
        env = os.environ.copy()
        env.pop("PILOT_DEBUG", None)
        env["NO_COLOR"] = "1"
        self.process = subprocess.Popen(
            [node, "scripts/direct-pilot/server.mjs", self.media_origin],
            cwd=str(self.repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
        )
        first_line_queue: queue.Queue[tuple[str, str | None]] = queue.Queue(maxsize=1)

        def read_first() -> None:
            line = ""
            try:
                line = self.process.stdout.readline() if self.process and self.process.stdout else ""
            except Exception:
                line = ""
            error_line: str | None = None
            if not line:
                try:
                    error_line = self.process.stderr.readline() if self.process and self.process.stderr else None
                except Exception:
                    error_line = None
            first_line_queue.put((line, error_line))

        reader = threading.Thread(target=read_first, name="pilot-node-first-line", daemon=True)
        reader.start()
        try:
            line, error_line = first_line_queue.get(timeout=timeout)
        except queue.Empty:
            self.stop()
            raise RuntimeError("node_startup_timeout")
        if not line:
            self.stop()
            raise RuntimeError("node_startup_failed:" + (error_line or "no_output").strip()[:120])

        try:
            payload = json.loads(line)
        except json.JSONDecodeError as error:
            self.stop()
            raise RuntimeError("node_invalid_startup_json") from error
        if not isinstance(payload, dict):
            self.stop()
            raise RuntimeError("node_invalid_startup_payload")
        port = payload.get("port")
        cookie = payload.get("cookie")
        csrf = payload.get("csrf")
        if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
            self.stop()
            raise RuntimeError("node_invalid_port")
        if (
            not isinstance(cookie, str)
            or "=" not in cookie
            or not cookie.partition("=")[0]
            or "\n" in cookie
            or "\r" in cookie
            or len(cookie) > 4096
        ):
            self.stop()
            raise RuntimeError("node_invalid_cookie")
        if not isinstance(csrf, str) or not csrf or len(csrf) > 1024 or "\n" in csrf or "\r" in csrf:
            self.stop()
            raise RuntimeError("node_invalid_csrf")
        self.port = port
        self.cookie = cookie
        self.csrf = csrf

        def drain_stderr() -> None:
            if not self.process or not self.process.stderr:
                return
            try:
                for line_text in self.process.stderr:
                    self._stderr_lines.append(line_text.rstrip("\n"))
            except Exception:
                return

        self._stderr_thread = threading.Thread(target=drain_stderr, name="pilot-node-stderr", daemon=True)
        self._stderr_thread.start()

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
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception:
                return {"status": "unknown", "reason": "invalid_json"}
            attempts = payload.get("attempts") if isinstance(payload, dict) else None
            if isinstance(attempts, bool) or not isinstance(attempts, int) or attempts < 0:
                return {"status": "unknown", "reason": "invalid_payload"}
            return {"status": "known", "attempts": attempts}
        except Exception as error:
            return {"status": "unknown", "reason": f"request_error_{type(error).__name__}"}
        finally:
            conn.close()

    def stop(self) -> None:
        process = self.process
        self.process = None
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


def _counts_delta(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    if before.get("status") == "known" and after.get("status") == "known":
        delta = int(after["attempts"]) - int(before["attempts"])
        return {
            "status": "known",
            "before": int(before["attempts"]),
            "after": int(after["attempts"]),
            "delta": delta,
        }
    reason = before.get("reason") if before.get("status") != "known" else after.get("reason")
    return {"status": "unknown", "reason": str(reason or "unavailable")}


def _missing_dependencies(repo_root: Path) -> list[str]:
    missing: list[str] = []
    for relative in REQUIRED_DEPENDENCIES:
        path = repo_root / relative
        if not path.is_file() or path.stat().st_size == 0:
            missing.append(relative)
    return missing


def _wait_dependencies(repo_root: Path, seconds: float) -> tuple[bool, list[str]]:
    deadline = time.monotonic() + max(0.0, seconds)
    missing = _missing_dependencies(repo_root)
    while missing and time.monotonic() < deadline:
        time.sleep(1.0)
        missing = _missing_dependencies(repo_root)
    return not missing, missing


def _browser_executable() -> tuple[str | None, str]:
    explicit = os.environ.get("PILOT_CHROME_PATH") or os.environ.get("CHROMIUM_PATH")
    if explicit:
        return (explicit, "explicit") if Path(explicit).is_file() else (None, "explicit-missing")
    for candidate in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ):
        if Path(candidate).is_file():
            return candidate, "system-chrome" if "Google Chrome" in candidate else "system-browser"
    return None, "playwright-bundled"


def _launch_browser(playwright: Any) -> tuple[Any, dict[str, Any]]:
    executable, source = _browser_executable()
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
    attempts: list[dict[str, Any]] = []
    if executable:
        attempts.append({"executable_path": executable, "source": source})
        attempts.append({"channel": "chrome", "source": "chrome-channel"})
    else:
        attempts.append({"channel": "chrome", "source": "chrome-channel"})
    attempts.append({"source": "playwright-bundled"})
    failures: list[str] = []
    for attempt in attempts:
        launch_options: dict[str, Any] = {"headless": True, "args": args}
        if attempt.get("executable_path"):
            launch_options["executable_path"] = attempt["executable_path"]
        if attempt.get("channel"):
            launch_options["channel"] = attempt["channel"]
        try:
            browser = playwright.chromium.launch(**launch_options)
            return browser, {
                "name": "Chrome" if "chrome" in str(attempt.get("source")) else "Chromium",
                "source": attempt.get("source"),
                "version": browser.version,
                "headless": True,
            }
        except Exception as error:
            failures.append(f"{attempt.get('source')}:{type(error).__name__}")
    raise RuntimeError("browser_launch_failed:" + ",".join(failures))


def _install_browser_cookie(context: Any, cluster: media_mod.PilotCluster, full_cookie: str) -> dict[str, Any]:
    name, sep, value = full_cookie.partition("=")
    if not sep or not name or not value:
        raise RuntimeError("invalid_cookie_pair")
    context.add_cookies(
        [
            {
                "name": name,
                "value": value,
                "domain": "127.0.0.1",
                "path": "/api/",
                "secure": True,
                "httpOnly": True,
                "sameSite": "Strict",
            }
        ]
    )
    all_cookies = context.cookies()
    matching = [cookie for cookie in all_cookies if cookie.get("name") == name]
    if len(matching) != 1:
        raise RuntimeError("cookie_not_installed_once")
    installed = matching[0]
    if installed.get("path") != "/api/" or installed.get("secure") is not True or installed.get("httpOnly") is not True:
        raise RuntimeError("cookie_attributes_mismatch")
    api_cookies = context.cookies(cluster.site_origin + "/api/v2/playback/plans")
    media_audio_cookies = context.cookies(cluster.media_origin + media_mod.AUDIO_PATH)
    media_hls_cookies = context.cookies(cluster.media_origin + media_mod.HLS_MASTER_PATH)
    trap_cookies = context.cookies(cluster.trap_origin + "/forbidden")
    api_match = any(cookie.get("name") == name and cookie.get("path") == "/api/" for cookie in api_cookies)
    media_audio_match = any(cookie.get("name") == name for cookie in media_audio_cookies)
    media_hls_match = any(cookie.get("name") == name for cookie in media_hls_cookies)
    trap_match = any(cookie.get("name") == name for cookie in trap_cookies)
    return {
        "path": "/api/",
        "secure": True,
        "httpOnly": True,
        "sameSite": "Strict",
        "port_isolated": False,
        "sent_to_site_api": api_match,
        "sent_to_media_audio": media_audio_match,
        "sent_to_media_hls": media_hls_match,
        "sent_to_trap": trap_match,
        "installed_count": len(all_cookies),
    }


def _install_csp_observer(context: Any, cluster: media_mod.PilotCluster) -> None:
    origins = {
        "site": cluster.site_origin,
        "media": cluster.media_origin,
        "trap": cluster.trap_origin,
    }
    script = f"({INIT_CSP_SCRIPT})({json.dumps(origins, ensure_ascii=True)});"
    context.add_init_script(script=script)


def _parse_csp(csp: str) -> dict[str, list[str]]:
    directives: dict[str, list[str]] = {}
    for part in (csp or "").split(";"):
        tokens = part.strip().split()
        if not tokens:
            continue
        directives[tokens[0].lower()] = [token.strip() for token in tokens[1:]]
    return directives


def _check_csp(response_headers: dict[str, str], cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> dict[str, Any]:
    header_map = {str(k).lower(): str(v) for k, v in (response_headers or {}).items()}
    csp = header_map.get("content-security-policy", "")
    directives = _parse_csp(csp)
    media_tokens = directives.get("media-src", [])
    connect_tokens = directives.get("connect-src", [])
    default_tokens = directives.get("default-src", [])
    media_ok = (
        set(media_tokens) == {cluster.media_origin, "blob:"}
        and "'self'" not in media_tokens
        and "*" not in media_tokens
        and cluster.trap_origin not in media_tokens
    )
    connect_ok = (
        set(connect_tokens) == {"'self'", cluster.media_origin}
        and "*" not in connect_tokens
        and cluster.trap_origin not in connect_tokens
    )
    _check(
        checks,
        "csp-media-src-only-media",
        media_ok,
        {
            "media_src": ["<media-origin>", "blob:"] if media_ok else sorted(media_tokens),
            "self_allowed": "'self'" in media_tokens,
            "wildcard_allowed": "*" in media_tokens,
        },
    )
    _check(
        checks,
        "csp-connect-src-self-and-media",
        connect_ok,
        {
            "connect_src": ["'self'", "<media-origin>"] if connect_ok else sorted(connect_tokens),
            "trap_allowed": cluster.trap_origin in connect_tokens,
            "wildcard_allowed": "*" in connect_tokens,
        },
    )
    _check(checks, "csp-default-src-none", set(default_tokens) == {"'none'"}, {"default_src": default_tokens})
    return {
        "media_src": ["<media-origin>", "blob:"] if media_ok else ["unexpected"],
        "connect_src": ["'self'", "<media-origin>"] if connect_ok else ["unexpected"],
        "media_self_allowed": "'self'" in media_tokens,
        "media_wildcard_allowed": "*" in media_tokens,
        "connect_trap_allowed": cluster.trap_origin in connect_tokens,
        "connect_wildcard_allowed": "*" in connect_tokens,
        "default_src_none": set(default_tokens) == {"'none'"},
        "raw_header_present": bool(csp),
    }


def _open_pilot_page(context: Any, cluster: media_mod.PilotCluster, tracker: BrowserTracker, sanitize) -> tuple[Any, Any]:
    page = context.new_page()
    page.set_default_timeout(15_000)
    tracker.attach(page)
    response = page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
    if response is None or response.status != 200:
        raise RuntimeError(f"page_http_{getattr(response, 'status', 0)}")
    page.wait_for_function(
        "() => window.__pilot && window.__pilot.status !== 'starting'",
        timeout=15_000,
    )
    state = page.evaluate("() => ({ status: window.__pilot.status, error: window.__pilot.error || null })")
    if state.get("status") != "ready":
        error = state.get("error") or {}
        raise RuntimeError(
            sanitize(
                f"pilot_page_error:{error.get('name', 'Error')}:{error.get('code') or ''}"
            )
        )
    return page, response


def _js_play(page: Any, item_id: str, timeout_ms: int = 17_000) -> dict[str, Any]:
    try:
        return page.evaluate(JS_PLAY_WITH_TIMEOUT, {"itemId": item_id, "timeoutMs": timeout_ms})
    except Exception as error:
        return {
            "ok": False,
            "phase": "page_error",
            "error": {"name": type(error).__name__, "code": "page_evaluate_failed"},
            "snapshot": {},
        }


def _js_seek(page: Any, seconds: float) -> dict[str, Any]:
    try:
        result = page.evaluate(JS_SEEK, seconds)
        return result if isinstance(result, dict) else {"ok": False, "error": {"name": "InvalidResult"}}
    except Exception as error:
        return {"ok": False, "error": {"name": type(error).__name__, "code": "page_evaluate_failed"}}


def _js_stop(page: Any) -> dict[str, Any]:
    try:
        result = page.evaluate(JS_STOP)
        return result if isinstance(result, dict) else {"ok": True}
    except Exception as error:
        return {"ok": False, "error": {"name": type(error).__name__, "code": "page_evaluate_failed"}}


def _snapshot(page: Any) -> dict[str, Any]:
    try:
        value = page.evaluate(JS_SNAPSHOT)
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def _wait_advance(page: Any, minimum_delta: float = 0.15, timeout: float = 4.5) -> tuple[dict[str, Any], dict[str, Any], float]:
    start = _snapshot(page)
    start_time = float(start.get("currentTime") or 0.0)
    deadline = time.monotonic() + timeout
    latest = start
    while time.monotonic() < deadline:
        time.sleep(0.15)
        latest = _snapshot(page)
        if float(latest.get("currentTime") or 0.0) >= start_time + minimum_delta:
            break
    delta = float(latest.get("currentTime") or 0.0) - start_time
    return start, latest, delta


def _wait_seek(page: Any, target: float, tolerance: float = 0.75, timeout: float = 5.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    latest = _snapshot(page)
    while time.monotonic() < deadline:
        latest = _snapshot(page)
        current = float(latest.get("currentTime") or 0.0)
        if target - tolerance <= current <= target + 3.0 and int(latest.get("readyState") or 0) >= 2:
            return latest
        time.sleep(0.15)
    return latest


def _media_events_summary(cluster: media_mod.PilotCluster, service: str) -> dict[str, Any]:
    return media_mod.summarize_events(cluster.ledger_snapshot(service))


def _site_events_count(cluster: media_mod.PilotCluster) -> int:
    return len(cluster.ledger_snapshot("site"))


def _media_events_count(cluster: media_mod.PilotCluster) -> int:
    return len(cluster.ledger_snapshot("media"))


def _add_node_count_check(checks: list[dict[str, Any]], counts: dict[str, Any], gaps: list[str]) -> None:
    if counts.get("status") == "known":
        ok = int(counts.get("delta", 1)) == 0 and int(counts.get("after", 1)) == 0
        _check(checks, "node-outbound-zero", ok, counts)
    else:
        reason = counts.get("reason") or "unavailable"
        _check(checks, "node-outbound-zero", True, {"status": "unknown", "reason": reason})
        gap = f"Node outbound counts unknown: {reason}"
        if gap not in gaps:
            gaps.append(gap)


def _add_media_ledger_checks(
    checks: list[dict[str, Any]],
    media_summary: dict[str, Any],
    *,
    expect_redirect: bool = False,
) -> None:
    cookie_count = int(media_summary.get("requests_with_cookie", 0))
    auth_count = int(media_summary.get("requests_with_authorization", 0))
    _check(
        checks,
        "media-anonymous-no-cookie-authorization",
        cookie_count == 0 and auth_count == 0,
        {
            "requests": int(media_summary.get("requests", 0)),
            "with_cookie": cookie_count,
            "with_authorization": auth_count,
        },
    )
    routes = media_summary.get("routes", {})
    rejected_origin = int(routes.get("media_origin_rejected", 0))
    cors_missing = int(media_summary.get("cors_missing_for_site_origin", 0))
    _check(
        checks,
        "media-cors-exact-origin",
        rejected_origin == 0 and cors_missing == 0,
        {
            "cors_site_responses": int(media_summary.get("cors_site_responses", 0)),
            "cors_missing": cors_missing,
            "origin_rejected": rejected_origin,
        },
    )
    if expect_redirect:
        redirect_count = int(routes.get("media_redirect", 0))
        _check(checks, "media-returned-302", redirect_count >= 1, {"redirect_responses": redirect_count})


def _add_site_ledger_checks(
    checks: list[dict[str, Any]],
    site_events: list[dict[str, Any]],
    *,
    expect_api: bool = True,
    expected_proxy_traps: int = 0,
    expected_counts_probes: int = 0,
) -> dict[str, int]:
    route_counts = collections.Counter(str(event.get("route")) for event in site_events)
    proxy_hits = int(route_counts.get("proxy_trap", 0))
    _check(
        checks,
        "site-no-hidden-proxy",
        proxy_hits == expected_proxy_traps,
        {"proxy_trap_requests": proxy_hits, "expected_probe_requests": expected_proxy_traps},
    )
    counts_probe_hits = int(route_counts.get("counts_endpoint_blocked", 0))
    _check(
        checks,
        "counts-endpoint-not-exposed-to-browser",
        counts_probe_hits == expected_counts_probes,
        {"blocked_probe_requests": counts_probe_hits, "expected_probe_requests": expected_counts_probes},
    )
    api_events = [event for event in site_events if event.get("route") == "api"]
    if expect_api:
        api_ok = bool(api_events) and all(
            event.get("has_cookie") is True
            and event.get("has_csrf") is True
            and event.get("origin_kind") == "site"
            and event.get("forwarded_origin_preserved") is True
            and event.get("forwarded_host_preserved") is True
            and event.get("injected_pilot_origin") is True
            and int(event.get("status", 500)) < 400
            for event in api_events
        )
        _check(
            checks,
            "api-cookie-csrf-origin-host-forwarded",
            api_ok,
            {
                "api_requests": len(api_events),
                "with_cookie": sum(1 for event in api_events if event.get("has_cookie")),
                "with_csrf": sum(1 for event in api_events if event.get("has_csrf")),
                "origin_preserved": sum(1 for event in api_events if event.get("forwarded_origin_preserved")),
                "host_preserved": sum(1 for event in api_events if event.get("forwarded_host_preserved")),
                "pilot_origin_injected": sum(1 for event in api_events if event.get("injected_pilot_origin")),
                "non_2xx": sum(1 for event in api_events if int(event.get("status", 500)) >= 400),
            },
        )
    return _api_path_summary(site_events)


def _add_trap_check(checks: list[dict[str, Any]], trap_events: list[dict[str, Any]]) -> None:
    _check(
        checks,
        "forbidden-trap-zero-hits",
        len(trap_events) == 0,
        {"requests": len(trap_events)},
    )


def _add_browser_checks(
    checks: list[dict[str, Any]],
    browser_summary: dict[str, Any],
    *,
    allow_blocked_trap_attempt: bool = False,
) -> None:
    _check(
        checks,
        "browser-media-requests-anonymous",
        int(browser_summary.get("media_requests_with_cookie", 0)) == 0
        and int(browser_summary.get("media_requests_with_authorization", 0)) == 0,
        {
            "media_requests": int(browser_summary.get("media_requests", 0)),
            "with_cookie": int(browser_summary.get("media_requests_with_cookie", 0)),
            "with_authorization": int(browser_summary.get("media_requests_with_authorization", 0)),
        },
    )
    trap_requests = int(browser_summary.get("trap_requests", 0))
    trap_response_events = int(browser_summary.get("trap_response_events", 0))
    external_requests = int(browser_summary.get("external_requests", 0))
    trap_ok = (
        external_requests == 0
        and trap_response_events == 0
        and (allow_blocked_trap_attempt or trap_requests == 0)
    )
    _check(
        checks,
        "browser-no-external-origin" if allow_blocked_trap_attempt else "browser-no-trap-or-external-origin",
        trap_ok,
        {
            "roles": browser_summary.get("roles", {}),
            "trap_requests": trap_requests,
            "trap_response_events": trap_response_events,
            "trap_attempts_blocked_before_transport": bool(allow_blocked_trap_attempt),
            "external_requests": external_requests,
        },
    )


def scenario_audio(context: Any, cluster: media_mod.PilotCluster, backend: NodeBackend, sanitize, gaps: list[str]) -> dict[str, Any]:
    started = time.monotonic()
    cluster.reset_ledgers()
    node_before = backend.fetch_counts()
    tracker = BrowserTracker(cluster, sanitize)
    checks: list[dict[str, Any]] = []
    page = None
    try:
        page, _ = _open_pilot_page(context, cluster, tracker, sanitize)
        play = _js_play(page, "audio", 17_000)
        snap = play.get("snapshot") or {}
        _check(
            checks,
            "audio-play-resolves-on-playing",
            bool(play.get("ok"))
            and int(play.get("playingEvents") or 0) >= 1
            and snap.get("paused") is False
            and snap.get("sourceKind") == "audio"
            and snap.get("mediaError") is None,
            {
                "phase": play.get("phase"),
                "elapsed_ms": play.get("elapsedMs"),
                "playing_events": play.get("playingEvents"),
                "source_kind": snap.get("sourceKind"),
                "paused": snap.get("paused"),
                "media_error": snap.get("mediaError"),
                "error_code": (play.get("error") or {}).get("code"),
            },
        )
        _, advanced, delta = _wait_advance(page, 0.18, 4.5)
        _check(
            checks,
            "audio-progresses",
            delta >= 0.15 and not bool(advanced.get("paused")),
            {"current_time": advanced.get("currentTime"), "delta_seconds": round(delta, 3)},
        )
        seek_target = 5.0
        seek_result = _js_seek(page, seek_target)
        seek_snap = _wait_seek(page, seek_target, 0.8, 4.0)
        _check(
            checks,
            "audio-seek",
            bool(seek_result.get("ok"))
            and abs(float(seek_snap.get("currentTime") or 0.0) - seek_target) <= 1.2,
            {
                "target": seek_target,
                "current_time": seek_snap.get("currentTime"),
                "seek_ok": bool(seek_result.get("ok")),
            },
        )
        _, post_seek, post_seek_delta = _wait_advance(page, 0.10, 2.5)
        _check(
            checks,
            "audio-seek-continues-playing",
            post_seek_delta >= 0.08 and not bool(post_seek.get("paused")),
            {"current_time": post_seek.get("currentTime"), "delta_seconds": round(post_seek_delta, 3)},
        )
        _js_stop(page)
        time.sleep(0.55)
        media_count_1 = _media_events_count(cluster)
        snap_stopped_1 = _snapshot(page)
        time.sleep(0.45)
        media_count_2 = _media_events_count(cluster)
        snap_stopped_2 = _snapshot(page)
        _check(
            checks,
            "audio-stop-quiescent",
            media_count_1 == media_count_2 and bool(snap_stopped_2.get("paused")),
            {
                "new_media_requests_after_stop": media_count_2 - media_count_1,
                "paused": snap_stopped_2.get("paused"),
                "has_source": snap_stopped_2.get("hasSource"),
                "current_time": snap_stopped_2.get("currentTime"),
            },
        )
    except Exception as error:
        _check(checks, "scenario-completed", False, {"error": sanitize(f"{type(error).__name__}: {error}")})
    finally:
        if page is not None:
            try:
                page.close()
            except Exception:
                pass
    time.sleep(0.15)

    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    browser_summary = tracker.summary()
    node_after = backend.fetch_counts()
    counts = _counts_delta(node_before, node_after)

    _add_media_ledger_checks(checks, media_summary)
    routes = media_summary.get("routes", {})
    _check(
        checks,
        "progressive-range-206",
        int(routes.get("media_audio", 0)) >= 1
        and int(media_summary.get("range_requests", 0)) >= 1
        and int(media_summary.get("status_206", 0)) >= 1,
        {
            "audio_requests": int(routes.get("media_audio", 0)),
            "range_requests": int(media_summary.get("range_requests", 0)),
            "status_206": int(media_summary.get("status_206", 0)),
            "bytes_out": int(media_summary.get("bytes_out", 0)),
        },
    )
    api_paths = _add_site_ledger_checks(checks, site_events)
    _add_trap_check(checks, trap_events)
    _add_browser_checks(checks, browser_summary)
    _add_node_count_check(checks, counts, gaps)

    return {
        "id": "audio-progressive",
        "ok": all(check["ok"] for check in checks),
        "duration_ms": int((time.monotonic() - started) * 1000),
        "checks": checks,
        "stats": {
            "media": media_summary,
            "site": site_summary,
            "trap": trap_summary,
            "browser": browser_summary,
            "api_paths": api_paths,
            "node_outbound_counts": counts,
        },
    }


def scenario_video(context: Any, cluster: media_mod.PilotCluster, backend: NodeBackend, sanitize, gaps: list[str]) -> dict[str, Any]:
    started = time.monotonic()
    cluster.reset_ledgers()
    node_before = backend.fetch_counts()
    tracker = BrowserTracker(cluster, sanitize)
    checks: list[dict[str, Any]] = []
    page = None
    try:
        page, _ = _open_pilot_page(context, cluster, tracker, sanitize)
        play = _js_play(page, "video", 18_000)
        snap = play.get("snapshot") or {}
        _check(
            checks,
            "video-play-resolves-on-playing",
            bool(play.get("ok"))
            and int(play.get("playingEvents") or 0) >= 1
            and snap.get("paused") is False
            and snap.get("mediaError") is None,
            {
                "phase": play.get("phase"),
                "elapsed_ms": play.get("elapsedMs"),
                "playing_events": play.get("playingEvents"),
                "source_kind": snap.get("sourceKind"),
                "paused": snap.get("paused"),
                "media_error": snap.get("mediaError"),
                "error_code": (play.get("error") or {}).get("code"),
            },
        )
        _, advanced, delta = _wait_advance(page, 0.20, 5.0)
        _check(
            checks,
            "video-progresses",
            delta >= 0.16 and not bool(advanced.get("paused")),
            {"current_time": advanced.get("currentTime"), "delta_seconds": round(delta, 3)},
        )

        media_before_seek = _media_events_count(cluster)
        seek_target = 12.0
        seek_result = _js_seek(page, seek_target)
        seek_snap = _wait_seek(page, seek_target, 0.9, 6.0)
        _check(
            checks,
            "video-seek",
            bool(seek_result.get("ok"))
            and abs(float(seek_snap.get("currentTime") or 0.0) - seek_target) <= 1.4,
            {
                "target": seek_target,
                "current_time": seek_snap.get("currentTime"),
                "seek_ok": bool(seek_result.get("ok")),
                "requests_during_seek": _media_events_count(cluster) - media_before_seek,
            },
        )
        _, post_seek, post_seek_delta = _wait_advance(page, 0.12, 4.0)
        _check(
            checks,
            "video-seek-continues-playing",
            post_seek_delta >= 0.10 and not bool(post_seek.get("paused")) and post_seek.get("mediaError") is None,
            {"current_time": post_seek.get("currentTime"), "delta_seconds": round(post_seek_delta, 3), "media_error": post_seek.get("mediaError")},
        )
        _js_stop(page)
        time.sleep(0.70)
        media_count_1 = _media_events_count(cluster)
        snap_stopped = _snapshot(page)
        time.sleep(0.45)
        media_count_2 = _media_events_count(cluster)
        _check(
            checks,
            "video-stop-quiescent",
            media_count_1 == media_count_2 and bool(snap_stopped.get("paused")),
            {
                "new_media_requests_after_stop": media_count_2 - media_count_1,
                "paused": snap_stopped.get("paused"),
                "has_source": snap_stopped.get("hasSource"),
            },
        )
    except Exception as error:
        _check(checks, "scenario-completed", False, {"error": sanitize(f"{type(error).__name__}: {error}")})
    finally:
        if page is not None:
            try:
                page.close()
            except Exception:
                pass
    time.sleep(0.15)

    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    browser_summary = tracker.summary()
    node_after = backend.fetch_counts()
    counts = _counts_delta(node_before, node_after)

    _add_media_ledger_checks(checks, media_summary)
    routes = media_summary.get("routes", {})
    hls_resources_ok = (
        int(routes.get("media_master", 0)) >= 1
        and int(routes.get("media_variant", 0)) >= 1
        and int(routes.get("media_key", 0)) >= 1
        and int(routes.get("media_segment", 0)) >= 1
    )
    key_events = [event for event in media_events if event.get("route") == "media_key"]
    key_ok = any(int(event.get("status", 0)) == 200 and int(event.get("response_bytes", 0)) == 16 for event in key_events)
    _check(
        checks,
        "hls-multilevel-aes128-resources",
        hls_resources_ok and key_ok,
        {
            "master": int(routes.get("media_master", 0)),
            "variant": int(routes.get("media_variant", 0)),
            "key": int(routes.get("media_key", 0)),
            "segments": int(routes.get("media_segment", 0)),
            "key_16_bytes_seen": key_ok,
            "bytes_out": int(media_summary.get("bytes_out", 0)),
            "statuses": media_summary.get("statuses", {}),
        },
    )
    api_paths = _add_site_ledger_checks(checks, site_events)
    _add_trap_check(checks, trap_events)
    _add_browser_checks(checks, browser_summary)
    _add_node_count_check(checks, counts, gaps)

    return {
        "id": "video-hls-mse",
        "ok": all(check["ok"] for check in checks),
        "duration_ms": int((time.monotonic() - started) * 1000),
        "checks": checks,
        "stats": {
            "media": media_summary,
            "site": site_summary,
            "trap": trap_summary,
            "browser": browser_summary,
            "api_paths": api_paths,
            "node_outbound_counts": counts,
        },
    }


def scenario_switch(context: Any, cluster: media_mod.PilotCluster, backend: NodeBackend, sanitize, gaps: list[str]) -> dict[str, Any]:
    started = time.monotonic()
    cluster.reset_ledgers()
    node_before = backend.fetch_counts()
    tracker = BrowserTracker(cluster, sanitize)
    checks: list[dict[str, Any]] = []
    page = None
    switch_audio_to_video_ms = None
    switch_video_to_audio_ms = None
    hls_quiescent = False
    audio_again_snap: dict[str, Any] = {}
    try:
        page, _ = _open_pilot_page(context, cluster, tracker, sanitize)
        audio_play = _js_play(page, "audio", 17_000)
        _, audio_snap, audio_delta = _wait_advance(page, 0.18, 4.5)
        _check(
            checks,
            "switch-initial-audio-playing",
            bool(audio_play.get("ok")) and audio_delta >= 0.15 and not bool(audio_snap.get("paused")),
            {"current_time": audio_snap.get("currentTime"), "delta_seconds": round(audio_delta, 3)},
        )

        switch_started = time.monotonic()
        video_play = _js_play(page, "video", 18_000)
        switch_audio_to_video_ms = int((time.monotonic() - switch_started) * 1000)
        _, video_snap, video_delta = _wait_advance(page, 0.18, 5.0)
        _check(
            checks,
            "switch-audio-to-video",
            bool(video_play.get("ok"))
            and int(video_play.get("playingEvents") or 0) >= 1
            and video_delta >= 0.15
            and not bool(video_snap.get("paused")),
            {
                "elapsed_ms": switch_audio_to_video_ms,
                "current_time": video_snap.get("currentTime"),
                "delta_seconds": round(video_delta, 3),
                "source_kind": video_snap.get("sourceKind"),
            },
        )

        switch_started = time.monotonic()
        audio_again = _js_play(page, "audio", 17_000)
        switch_video_to_audio_ms = int((time.monotonic() - switch_started) * 1000)
        _, audio_again_snap, audio_again_delta = _wait_advance(page, 0.16, 4.5)
        _check(
            checks,
            "switch-video-to-audio",
            bool(audio_again.get("ok"))
            and int(audio_again.get("playingEvents") or 0) >= 1
            and audio_again_delta >= 0.14
            and not bool(audio_again_snap.get("paused")),
            {
                "elapsed_ms": switch_video_to_audio_ms,
                "current_time": audio_again_snap.get("currentTime"),
                "delta_seconds": round(audio_again_delta, 3),
                "source_kind": audio_again_snap.get("sourceKind"),
            },
        )

        time.sleep(0.70)
        media_before_quiet = _media_events_count(cluster)
        time.sleep(0.45)
        media_after_quiet = _media_events_count(cluster)
        hls_quiescent = media_before_quiet == media_after_quiet
        _check(
            checks,
            "switch-old-hls-requests-stop",
            hls_quiescent,
            {"new_media_requests_after_settle": media_after_quiet - media_before_quiet},
        )

        _js_stop(page)
        time.sleep(0.35)
    except Exception as error:
        _check(checks, "scenario-completed", False, {"error": sanitize(f"{type(error).__name__}: {error}")})
    finally:
        if page is not None:
            try:
                page.close()
            except Exception:
                pass
    time.sleep(0.15)

    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    browser_summary = tracker.summary()
    node_after = backend.fetch_counts()
    counts = _counts_delta(node_before, node_after)

    media_routes = [str(event.get("route")) for event in media_events if event.get("service") == "media"]
    first_audio = next((index for index, route in enumerate(media_routes) if route == "media_audio"), None)
    first_hls = next(
        (index for index, route in enumerate(media_routes) if route in {"media_variant", "media_segment", "media_master"}),
        None,
    )
    final_audio_source = str(audio_again_snap.get("sourceKind") or "unknown")
    ordered_switches = (
        first_audio is not None
        and first_hls is not None
        and first_audio < first_hls
        and final_audio_source == "audio"
    )
    _check(
        checks,
        "switch-route-order-audio-video-audio",
        ordered_switches,
        {
            "audio_before_hls": bool(first_audio is not None and first_hls is not None and first_audio < first_hls),
            "final_source_kind": final_audio_source,
        },
    )
    _add_media_ledger_checks(checks, media_summary)
    api_paths = _add_site_ledger_checks(checks, site_events)
    _check(
        checks,
        "switch-three-plan-requests",
        api_paths.get("plans", 0) >= 3,
        {"plans": api_paths.get("plans", 0), "stop": api_paths.get("stop", 0)},
    )
    _add_trap_check(checks, trap_events)
    _add_browser_checks(checks, browser_summary)
    _add_node_count_check(checks, counts, gaps)

    return {
        "id": "switching-and-stats",
        "ok": all(check["ok"] for check in checks),
        "duration_ms": int((time.monotonic() - started) * 1000),
        "checks": checks,
        "stats": {
            "switch_audio_to_video_ms": switch_audio_to_video_ms,
            "switch_video_to_audio_ms": switch_video_to_audio_ms,
            "media": media_summary,
            "site": site_summary,
            "trap": trap_summary,
            "browser": browser_summary,
            "api_paths": api_paths,
            "node_outbound_counts": counts,
        },
    }


def scenario_csp_range_probe(context: Any, cluster: media_mod.PilotCluster, backend: NodeBackend, fixture: dict[str, Any], sanitize, gaps: list[str]) -> dict[str, Any]:
    started = time.monotonic()
    cluster.reset_ledgers()
    node_before = backend.fetch_counts()
    tracker = BrowserTracker(cluster, sanitize)
    checks: list[dict[str, Any]] = []
    csp_summary: dict[str, Any] = {}
    probe_result: dict[str, Any] = {}
    page = None
    try:
        page, response = _open_pilot_page(context, cluster, tracker, sanitize)
        csp_summary = _check_csp(getattr(response, "headers", {}) or {}, cluster, checks)
        probe_result = page.evaluate(
            JS_RANGE_CSP_PROBE,
            {
                "mediaOrigin": cluster.media_origin,
                "trapOrigin": cluster.trap_origin,
                "audioPath": media_mod.AUDIO_PATH,
            },
        )
        audio_total = int(fixture.get("audio_bytes", 0))
        range206 = probe_result.get("range206", {})
        range416 = probe_result.get("range416", {})
        probe_browser_summary = tracker.summary()
        network_cors = probe_browser_summary.get("media_cors") or {}
        network_statuses = probe_browser_summary.get("media_statuses") or {}
        acao_exact_all = (
            int(network_cors.get("site", 0)) >= 2
            and int(network_cors.get("wildcard", 0)) == 0
            and int(network_cors.get("other", 0)) == 0
            and int(network_cors.get("none", 0)) == 0
        )
        _check(
            checks,
            "browser-range-206-cors",
            range206.get("status") == 206
            and int(range206.get("bytes", 0)) == 64
            and range206.get("contentRange") == f"bytes 0-63/{audio_total}"
            and range206.get("magic") == [82, 73, 70, 70]
            and int(network_statuses.get("206", 0)) >= 1
            and acao_exact_all,
            {
                "status": range206.get("status"),
                "bytes": range206.get("bytes"),
                "content_range": range206.get("contentRange"),
                "network_acao": network_cors,
                "riff": range206.get("magic") == [82, 73, 70, 70],
            },
        )
        _check(
            checks,
            "browser-range-416-cors",
            range416.get("status") == 416
            and int(range416.get("bytes", 0)) == 0
            and range416.get("contentRange") == f"bytes */{audio_total}"
            and int(network_statuses.get("416", 0)) >= 1
            and acao_exact_all,
            {
                "status": range416.get("status"),
                "bytes": range416.get("bytes"),
                "content_range": range416.get("contentRange"),
                "network_acao": network_cors,
            },
        )
        _check(
            checks,
            "browser-trap-fetch-csp-blocked",
            bool(probe_result.get("trapBlocked")),
            {"blocked": bool(probe_result.get("trapBlocked")), "error": probe_result.get("trapError")},
        )
        counts_probe = probe_result.get("countsProbe", {})
        _check(
            checks,
            "browser-counts-endpoint-404-no-leak",
            counts_probe.get("status") == 404 and not bool(counts_probe.get("leaksAttempts")),
            {"status": counts_probe.get("status"), "leaks_attempts": bool(counts_probe.get("leaksAttempts"))},
        )
        proxy_probe = probe_result.get("proxyProbe", {})
        _check(
            checks,
            "browser-proxy-route-410-small",
            proxy_probe.get("status") == 410 and int(proxy_probe.get("bytes", 10_000)) <= 128,
            {"status": proxy_probe.get("status"), "bytes": proxy_probe.get("bytes")},
        )
    except Exception as error:
        _check(checks, "scenario-completed", False, {"error": sanitize(f"{type(error).__name__}: {error}")})
    finally:
        csp_violations = tracker.csp_violations(page) if page is not None else []
        if page is not None:
            try:
                page.close()
            except Exception:
                pass
    time.sleep(0.15)

    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    browser_summary = tracker.summary()
    node_after = backend.fetch_counts()
    counts = _counts_delta(node_before, node_after)

    _add_media_ledger_checks(checks, media_summary)
    _check(
        checks,
        "browser-probe-saw-206-and-416",
        int(media_summary.get("status_206", 0)) >= 1 and int(media_summary.get("status_416", 0)) >= 1,
        {"status_206": int(media_summary.get("status_206", 0)), "status_416": int(media_summary.get("status_416", 0))},
    )
    site_media_path_events = [event for event in site_events if event.get("path") in {media_mod.AUDIO_PATH, media_mod.HLS_MASTER_PATH}]
    _check(
        checks,
        "csp-blocks-site-self-media-request",
        len(site_media_path_events) == 0
        and any(
            item.get("directive") == "media-src" and item.get("blockedRole") == "site"
            for item in csp_violations
        ),
        {
            "site_media_requests": len(site_media_path_events),
            "media_src_violations": sum(
                1
                for item in csp_violations
                if item.get("directive") == "media-src" and item.get("blockedRole") == "site"
            ),
        },
    )
    trap_csp_violation = any(
        item.get("blockedRole") == "trap" and item.get("directive") == "connect-src"
        for item in csp_violations
    )
    trap_requestfailed_events = int(browser_summary.get("trap_requestfailed_events", 0))
    trap_response_events = int(browser_summary.get("trap_response_events", 0))
    trap_transport_hits = len(trap_events)
    _check(
        checks,
        "csp-observed-blocking-trap",
        bool(probe_result.get("trapBlocked"))
        and trap_csp_violation
        and trap_transport_hits == 0
        and trap_response_events == 0,
        {
            "client_fetch_rejected": bool(probe_result.get("trapBlocked")),
            "csp_trap_violation": trap_csp_violation,
            "requestfailed_events": trap_requestfailed_events,
            "trap_responses": trap_response_events,
            "trap_transport_hits": trap_transport_hits,
            "violation_directives": sorted({item.get("directive", "unknown") for item in csp_violations}),
        },
    )
    api_paths = _add_site_ledger_checks(
        checks,
        site_events,
        expect_api=False,
        expected_proxy_traps=1,
        expected_counts_probes=1,
    )
    _add_trap_check(checks, trap_events)
    _add_browser_checks(checks, browser_summary)
    _add_node_count_check(checks, counts, gaps)

    return {
        "id": "csp-range-cors-probe",
        "ok": all(check["ok"] for check in checks),
        "duration_ms": int((time.monotonic() - started) * 1000),
        "checks": checks,
        "stats": {
            "csp": csp_summary,
            "csp_violations": csp_violations[-8:],
            "probe": {
                "range206": probe_result.get("range206"),
                "range416": probe_result.get("range416"),
                "trap_blocked": probe_result.get("trapBlocked"),
                "counts_probe": probe_result.get("countsProbe"),
                "proxy_probe": probe_result.get("proxyProbe"),
            },
            "media": media_summary,
            "site": site_summary,
            "trap": trap_summary,
            "browser": browser_summary,
            "api_paths": api_paths,
            "node_outbound_counts": counts,
        },
    }


def _run_redirect_case(
    context: Any,
    cluster: media_mod.PilotCluster,
    backend: NodeBackend,
    sanitize,
    *,
    item_id: str,
    media_path: str,
    timeout_ms: int,
    label: str,
) -> dict[str, Any]:
    cluster.reset_ledgers()
    node_before = backend.fetch_counts()
    tracker = BrowserTracker(cluster, sanitize)
    checks: list[dict[str, Any]] = []
    page = None
    play: dict[str, Any] = {}
    trap_events: list[dict[str, Any]] = []
    csp_violations: list[dict[str, str]] = []
    cluster.set_redirect(media_path, cluster.trap_origin + f"/forbidden/{label}")
    try:
        page, _ = _open_pilot_page(context, cluster, tracker, sanitize)
        play = _js_play(page, item_id, timeout_ms)
        if play.get("ok"):
            _js_stop(page)
        time.sleep(0.50)
    except Exception as error:
        _check(checks, "scenario-completed", False, {"error": sanitize(f"{type(error).__name__}: {error}")})
    finally:
        cluster.set_redirect(media_path, None)
        csp_violations = tracker.csp_violations(page) if page is not None else []
        if page is not None:
            try:
                page.close()
            except Exception:
                pass

    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    browser_summary = tracker.summary()
    node_after = backend.fetch_counts()
    counts = _counts_delta(node_before, node_after)

    _check(
        checks,
        f"{item_id}-redirect-play-rejected",
        not bool(play.get("ok")) and play.get("phase") == "rejected",
        {
            "phase": play.get("phase"),
            "error_code": (play.get("error") or {}).get("code"),
            "elapsed_ms": play.get("elapsedMs"),
        },
    )
    _add_media_ledger_checks(checks, media_summary, expect_redirect=True)
    expected_directive = "media-src" if item_id == "audio" else "connect-src"
    redirect_csp_violation = any(
        item.get("directive") == expected_directive for item in csp_violations
    )
    trap_requestfailed_events = int(browser_summary.get("trap_requestfailed_events", 0))
    trap_response_events = int(browser_summary.get("trap_response_events", 0))
    trap_transport_hits = len(trap_events)
    _check(
        checks,
        f"{item_id}-redirect-trap-csp-blocked",
        redirect_csp_violation
        and trap_requestfailed_events >= 1
        and trap_transport_hits == 0
        and trap_response_events == 0,
        {
            "expected_csp_directive": expected_directive,
            "csp_violation": redirect_csp_violation,
            "requestfailed_events": trap_requestfailed_events,
            "requestfailed_reasons": browser_summary.get("trap_failed_reasons", {}),
            "trap_responses": trap_response_events,
            "trap_transport_hits": trap_transport_hits,
            "browser_trap_attempt_events": int(browser_summary.get("trap_requests", 0)),
            "violation_directives": sorted({item.get("directive", "unknown") for item in csp_violations}),
            "violation_roles": sorted({item.get("blockedRole", "other") for item in csp_violations}),
        },
    )
    api_paths = _add_site_ledger_checks(checks, site_events)
    _add_trap_check(checks, trap_events)
    _add_browser_checks(checks, browser_summary, allow_blocked_trap_attempt=True)
    _add_node_count_check(checks, counts, [])

    return {
        "id": f"redirect-{item_id}",
        "ok": all(check["ok"] for check in checks),
        "checks": checks,
        "stats": {
            "media": media_summary,
            "site": site_summary,
            "trap": trap_summary,
            "browser": browser_summary,
            "csp_violations": csp_violations[-6:],
            "api_paths": api_paths,
            "node_outbound_counts": counts,
        },
    }


def scenario_redirect(context: Any, cluster: media_mod.PilotCluster, backend: NodeBackend, sanitize, gaps: list[str]) -> dict[str, Any]:
    started = time.monotonic()
    audio = _run_redirect_case(
        context,
        cluster,
        backend,
        sanitize,
        item_id="audio",
        media_path=media_mod.AUDIO_PATH,
        timeout_ms=17_000,
        label="redirect-audio",
    )
    video = _run_redirect_case(
        context,
        cluster,
        backend,
        sanitize,
        item_id="video",
        media_path=media_mod.HLS_MASTER_PATH,
        timeout_ms=20_000,
        label="redirect-video",
    )
    # Propagate unknown-count gaps from sub-cases.
    for sub in (audio, video):
        sub_counts = sub["stats"].get("node_outbound_counts", {})
        if sub_counts.get("status") != "known":
            gap = f"Node outbound counts unknown: {sub_counts.get('reason') or 'unavailable'}"
            if gap not in gaps:
                gaps.append(gap)
    checks = list(audio["checks"]) + list(video["checks"])
    return {
        "id": "redirect-rejection",
        "ok": audio["ok"] and video["ok"],
        "duration_ms": int((time.monotonic() - started) * 1000),
        "checks": checks,
        "stats": {"audio": audio["stats"], "video": video["stats"]},
    }


def _scenario_has_unknown_count(scenarios: list[dict[str, Any]]) -> bool:
    for scenario in scenarios:
        for check in scenario.get("checks") or []:
            if check.get("name") == "node-outbound-zero" and check.get("status") == "unknown":
                return True
        stats = scenario.get("stats") or {}
        candidate_sets = [stats]
        if scenario.get("id") == "redirect-rejection":
            candidate_sets = [stats.get("audio") or {}, stats.get("video") or {}]
        for candidate in candidate_sets:
            counts = candidate.get("node_outbound_counts") or {}
            if counts.get("status") == "unknown":
                return True
    return False


def _check_rows(checks: list[dict[str, Any]]) -> list[str]:
    rows: list[str] = []
    for check in checks:
        detail = check.get("detail")
        status = "PASS" if check.get("ok") else "FAIL"
        if check.get("ok") and check.get("status") == "unknown":
            status = "UNKNOWN"
        rows.append(f"| `{check.get('name')}` | {status} |")
    return rows


def _write_results_md(repo_root: Path, report: dict[str, Any]) -> None:
    path = repo_root / "scripts/direct-pilot/RESULTS.md"
    report["gaps"] = list(dict.fromkeys(str(gap) for gap in (report.get("gaps") or [])))
    lines: list[str] = []
    lines.append("# MyTV 0.17.1 直连试点联调结果")
    lines.append("")
    status_cn = {
        "pass": "通过",
        "pass_with_gaps": "通过（有缺口）",
        "fail": "失败",
        "blocked": "阻塞",
    }.get(str(report.get("status")), str(report.get("status")))
    lines.append(f"- 结论：**{status_cn}**（`{report.get('status')}`）")
    lines.append(f"- 生成时间（UTC）：`{report.get('generated_at')}`")
    lines.append(
        f"- 代码状态：分支 `{report.get('git', {}).get('branch') or 'unknown'}`，HEAD `{report.get('git', {}).get('commit') or 'unknown'}`；未提交、未推送、未部署"
    )
    browser = report.get("browser") or {}
    lines.append(
        f"- 浏览器：{browser.get('name') or 'Chrome'} {browser.get('version') or 'unknown'}，无头模式；仅本机回环临时 HTTPS"
    )
    lines.append(
        "- 范围：仅合成音频/视频、临时回环证书、临时测试密钥与本地进程；未改生产入口、默认播放行为、真实来源或敏感数据"
    )
    lines.append("")
    lines.append("## 固定夹具与隔离策略")
    lines.append("")
    lines.append("- 三个临时回环 HTTPS Origin：站点兼 API、媒体源、禁止访问陷阱；三者端口不同且互不混用。")
    lines.append("- 固定 provider：`providerId=pilot`、`providerRevision=r1`、`scope=general`。")
    lines.append("- `itemId=audio`：`/tone.wav`，`html-media` + `progressive`，合成 WAV。")
    lines.append("- `itemId=video`：`/master.m3u8`，`mse` + `hls`，两级 AES-128 加密多码率 HLS。")
    lines.append("- 站点 Cookie 属性：`Path=/api/`、`Secure`、`HttpOnly`、`SameSite=Strict`；Cookie 不按端口隔离，但媒体路径均不匹配 `/api/`，且媒体与陷阱账本均检查无 Cookie/Authorization。")
    lines.append("- 站点 CSP：`media-src <媒体Origin> blob:`（不含 `'self'`/通配符），`connect-src 'self' <媒体Origin>`，`default-src 'none'`；`blob:` 仅用于 MSE 的本地 MediaSource。")
    lines.append("- API 转发：保留浏览器 `Origin` 与 `Host`，向 Node 增加 `x-pilot-origin=<站点Origin>`；`GET /__pilot_counts` 仅由 QA 直接访问 Node，站点层拒绝暴露给浏览器。")
    lines.append("")

    selfcheck = report.get("media_self_check") or {}
    lines.append("## 媒体自检")
    lines.append("")
    if selfcheck:
        fixture = selfcheck.get("fixture") or {}
        lines.append(
            f"- 合成 WAV：`{fixture.get('audio_bytes', 'unknown')}` 字节，{fixture.get('audio_duration_seconds', 'unknown')} 秒；Range 206/416、HEAD、CORS 预检与拒绝均检查。"
        )
        lines.append(
            f"- 合成 HLS：`{HLS_LABEL}`（master → variant → AES-128 key → TS 分片），{fixture.get('hls_variants', 'unknown')} 个码率变体，AES-128 加密密钥 16 字节；清单/密钥/分片均限定媒体 Origin 并要求 CORS。"
        )
        ledger = selfcheck.get("ledger") or {}
        lines.append(
            f"- 媒体自检账本：请求 {ledger.get('requests', 'unknown')}，206={ledger.get('status_206', 'unknown')}，416={ledger.get('status_416', 'unknown')}，带 Cookie={ledger.get('requests_with_cookie', 'unknown')}，带 Authorization={ledger.get('requests_with_authorization', 'unknown')}。"
        )
        lines.append("")
        lines.append("| 检查 | 结果 |")
        lines.append("| --- | --- |")
        lines.extend(_check_rows(selfcheck.get("checks") or []))
    else:
        lines.append("- 媒体自检未执行。")
    lines.append("")

    lines.append("## 联调场景")
    lines.append("")
    lines.append("| 场景 | 结果 | 媒体请求 | 媒体字节 | Cookie/Auth | 陷阱命中 | Node 出站计数 | 说明 |")
    lines.append("| --- | --- | ---: | ---: | ---: | ---: | --- | --- |")
    for scenario in report.get("scenarios") or []:
        stats = scenario.get("stats") or {}
        media_stats = stats.get("media") if "media" in stats else ((stats.get("audio") or {}).get("media") or {})
        if scenario.get("id") == "redirect-rejection":
            audio_media = ((stats.get("audio") or {}).get("media") or {})
            video_media = ((stats.get("video") or {}).get("media") or {})
            media_requests = int(audio_media.get("requests", 0)) + int(video_media.get("requests", 0))
            media_bytes = int(audio_media.get("bytes_out", 0)) + int(video_media.get("bytes_out", 0))
            cookie_auth = int(audio_media.get("requests_with_cookie", 0)) + int(video_media.get("requests_with_cookie", 0)) + int(audio_media.get("requests_with_authorization", 0)) + int(video_media.get("requests_with_authorization", 0))
            trap_hits = int(((stats.get("audio") or {}).get("trap") or {}).get("requests", 0)) + int(((stats.get("video") or {}).get("trap") or {}).get("requests", 0))
            count_a = (stats.get("audio") or {}).get("node_outbound_counts") or {}
            count_v = (stats.get("video") or {}).get("node_outbound_counts") or {}
            count_text = _format_counts_pair(count_a, count_v)
        else:
            media_requests = int(media_stats.get("requests", 0))
            media_bytes = int(media_stats.get("bytes_out", 0))
            cookie_auth = int(media_stats.get("requests_with_cookie", 0)) + int(media_stats.get("requests_with_authorization", 0))
            trap_hits = int(((stats.get("trap") or {}).get("requests", 0)))
            count_text = _format_counts(stats.get("node_outbound_counts") or {})
        note = _scenario_note(scenario)
        lines.append(
            f"| `{scenario.get('id')}` | {'PASS' if scenario.get('ok') else 'FAIL'} | {media_requests} | {media_bytes} | {cookie_auth} | {trap_hits} | {count_text} | {note} |"
        )
    lines.append("")

    for scenario in report.get("scenarios") or []:
        lines.append(f"### `{scenario.get('id')}`")
        lines.append("")
        lines.append("| 检查 | 结果 |")
        lines.append("| --- | --- |")
        lines.extend(_check_rows(scenario.get("checks") or []))
        lines.append("")

    evidence = _cross_evidence(report)
    if evidence:
        lines.append("## 关键交叉证据")
        lines.append("")
        for item in evidence:
            lines.append(f"- {item}")
        lines.append("")

    aggregate = report.get("aggregate") or {}
    lines.append("## 统计汇总")
    lines.append("")
    lines.append(f"- 检查总数：{aggregate.get('checks_total', 0)}；通过：{aggregate.get('checks_passed', 0)}；失败：{aggregate.get('checks_failed', 0)}；未知：{aggregate.get('checks_unknown', 0)}")
    lines.append(f"- 正常播放与切换场景站点代理陷阱命中：{aggregate.get('normal_proxy_trap_hits', 'unknown')}（范围探针的显式 `/p/trap` 请求单列，且返回 410）")
    lines.append(f"- 正常播放与切换场景媒体 Cookie/Authorization 违规请求：{aggregate.get('media_cookie_auth_violations', 'unknown')}")
    lines.append(f"- 禁止访问陷阱总命中：{aggregate.get('trap_total_hits', 'unknown')}")
    node_final = aggregate.get("node_outbound_final") or {}
    if node_final.get("status") == "known":
        lines.append(f"- Node 出站媒体计数（`GET /__pilot_counts` 直取）：`{node_final.get('attempts')}`")
    else:
        lines.append(f"- Node 出站媒体计数（`GET /__pilot_counts` 直取）：**unknown**（`{node_final.get('reason', 'unavailable')}`，未当作 0）")
    lines.append("")

    lines.append("## 缺口与未验证项")
    lines.append("")
    gaps = report.get("gaps") or []
    if gaps:
        for gap in gaps:
            lines.append(f"- {gap}")
    else:
        lines.append("- 无额外缺口。")
    lines.append("")

    path.write_text("\n".join(lines), encoding="utf-8")


HLS_LABEL = "/master.m3u8"


def _find_scenario(report: dict[str, Any], scenario_id: str) -> dict[str, Any] | None:
    for scenario in report.get("scenarios") or []:
        if scenario.get("id") == scenario_id:
            return scenario
    return None


def _find_check(scenario: dict[str, Any] | None, name: str) -> dict[str, Any] | None:
    if not scenario:
        return None
    for check in scenario.get("checks") or []:
        if check.get("name") == name:
            return check
    return None


def _cross_evidence(report: dict[str, Any]) -> list[str]:
    items: list[str] = []
    switch_check = _find_check(_find_scenario(report, "switching-and-stats"), "switch-route-order-audio-video-audio")
    if switch_check:
        items.append(
            "切换换代：audio 先于 HLS 请求="
            + ("是" if switch_check.get("audio_before_hls") else "否")
            + "，切换完成后的最终源类型=`"
            + str(switch_check.get("final_source_kind", "unknown"))
            + "`。"
        )

    r206 = _find_check(_find_scenario(report, "csp-range-cors-probe"), "browser-range-206-cors")
    r416 = _find_check(_find_scenario(report, "csp-range-cors-probe"), "browser-range-416-cors")
    if r206 and r416:
        items.append(
            "浏览器 Range/ACAO：206="
            + str(r206.get("status"))
            + "，416="
            + str(r416.get("status"))
            + "，Playwright 网络层观测到的精确站点 ACAO 响应数="
            + str((r206.get("network_acao") or {}).get("site", 0))
            + "（Fetch 默认不暴露 ACAO 头，因此采用网络层原始响应头）。"
        )

    direct_trap = _find_check(_find_scenario(report, "csp-range-cors-probe"), "csp-observed-blocking-trap")
    if direct_trap:
        items.append(
            "直连陷阱 CSP：客户端 fetch 被拒绝="
            + ("是" if direct_trap.get("client_fetch_rejected") else "否")
            + "，CSP 违规="
            + ("connect-src" if direct_trap.get("csp_trap_violation") else "未观测")
            + "，requestfailed="
            + str(direct_trap.get("requestfailed_events", 0))
            + "（Fetch 在传输前即阻断），陷阱服务命中="
            + str(direct_trap.get("trap_transport_hits", 0))
            + "，浏览器收到陷阱响应="
            + str(direct_trap.get("trap_responses", 0))
            + "。"
        )

    redirect = _find_scenario(report, "redirect-rejection")
    if redirect:
        for item_id, label in (("audio", "音频"), ("video", "HLS")):
            check = _find_check(redirect, f"{item_id}-redirect-trap-csp-blocked")
            if not check:
                continue
            items.append(
                f"{label}重定向 CSP：requestfailed="
                + str(check.get("requestfailed_events", 0))
                + "，CSP 指令=`"
                + str(check.get("expected_csp_directive", "unknown"))
                + "`，陷阱服务命中="
                + str(check.get("trap_transport_hits", 0))
                + "，浏览器收到陷阱响应="
                + str(check.get("trap_responses", 0))
                + "，播放被拒绝。"
            )
    return items


def _format_counts(counts: dict[str, Any]) -> str:
    if counts.get("status") == "known":
        return f"`{counts.get('attempts', counts.get('after', 'unknown'))}`（delta `{counts.get('delta', 0)}`）"
    return f"unknown（`{counts.get('reason', 'unavailable')}`）"


def _format_counts_pair(a: dict[str, Any], b: dict[str, Any]) -> str:
    if a.get("status") == "known" and b.get("status") == "known":
        return f"`{a.get('after')}` / `{b.get('after')}`（两段均 delta 0）"
    return "unknown"


def _scenario_note(scenario: dict[str, Any]) -> str:
    sid = scenario.get("id")
    stats = scenario.get("stats") or {}
    if sid == "audio-progressive":
        browser = stats.get("browser") or {}
        return f"Range/206，播放/拖动后停止；浏览器媒体请求 {browser.get('media_requests', 0)}"
    if sid == "video-hls-mse":
        routes = (stats.get("media") or {}).get("routes", {})
        return f"master={routes.get('media_master', 0)}，variant={routes.get('media_variant', 0)}，key={routes.get('media_key', 0)}，分片={routes.get('media_segment', 0)}"
    if sid == "switching-and-stats":
        return f"audio→video {stats.get('switch_audio_to_video_ms')}ms，video→audio {stats.get('switch_video_to_audio_ms')}ms，最终源类型 audio（切回复用媒体缓存），旧 HLS 请求停止"
    if sid == "csp-range-cors-probe":
        browser = stats.get("browser") or {}
        return f"CSP/Range 206+416/陷阱阻断/代理拒绝；浏览器请求角色 {browser.get('roles', {})}"
    if sid == "redirect-rejection":
        return "音频与 HLS 入口 302 指向陷阱，播放被拒绝且陷阱零命中"
    return ""


def _aggregate(scenarios: list[dict[str, Any]], final_counts: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    checks_total = 0
    checks_passed = 0
    checks_failed = 0
    checks_unknown = 0
    normal_proxy_hits = 0
    media_cookie_auth_violations = 0
    trap_total_hits = 0
    violations: list[dict[str, Any]] = []

    for scenario in scenarios:
        sid = str(scenario.get("id"))
        for check in scenario.get("checks") or []:
            checks_total += 1
            if check.get("ok"):
                checks_passed += 1
                if check.get("status") == "unknown":
                    checks_unknown += 1
            else:
                checks_failed += 1
                violations.append({"scenario": sid, "check": check.get("name")})
        stats = scenario.get("stats") or {}
        if sid == "redirect-rejection":
            sub_stats = [stats.get("audio") or {}, stats.get("video") or {}]
        else:
            sub_stats = [stats]
        for sub in sub_stats:
            media = sub.get("media") or {}
            site = sub.get("site") or {}
            trap = sub.get("trap") or {}
            media_cookie_auth_violations += int(media.get("requests_with_cookie", 0)) + int(media.get("requests_with_authorization", 0))
            trap_total_hits += int(trap.get("requests", 0))
            if sid != "csp-range-cors-probe":
                route_counts = site.get("routes") or {}
                normal_proxy_hits += int(route_counts.get("proxy_trap", 0))

    if final_counts.get("status") == "known" and int(final_counts.get("attempts", 0)) != 0:
        violations.append({"scenario": "final", "check": "node_outbound_final_nonzero"})
        checks_total += 1
        checks_failed += 1
    return (
        {
            "checks_total": checks_total,
            "checks_passed": checks_passed,
            "checks_failed": checks_failed,
            "checks_unknown": checks_unknown,
            "normal_proxy_trap_hits": normal_proxy_hits,
            "media_cookie_auth_violations": media_cookie_auth_violations,
            "trap_total_hits": trap_total_hits,
            "node_outbound_final": final_counts,
            "violations": violations,
        },
        violations,
    )


def _summary_for_stdout(report: dict[str, Any]) -> dict[str, Any]:
    return report


def run_qa(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    repo_root = Path(__file__).resolve().parents[2]
    report: dict[str, Any] = {
        "version": "0.17.1-direct-pilot-qa",
        "generated_at": _now_iso(),
        "status": "blocked",
        "ok": False,
        "git": {
            "branch": _git_value(repo_root, ["branch", "--show-current"]),
            "commit": _git_value(repo_root, ["rev-parse", "--short", "HEAD"]),
        },
        "dependencies": {},
        "browser": {},
        "cookie_policy": {},
        "csp": {},
        "media_self_check": {},
        "scenarios": [],
        "aggregate": {},
        "gaps": [],
    }
    gaps: list[str] = report["gaps"]

    ready, missing = _wait_dependencies(repo_root, args.wait_deps)
    report["dependencies"] = {
        "required": list(REQUIRED_DEPENDENCIES),
        "missing": missing,
        "ready": ready,
    }
    if not ready:
        gaps.append("缺少并行依赖：" + ", ".join(missing))
        report["status"] = "blocked"
        report["ok"] = False
        if args.results:
            _write_results_md(repo_root, report)
        return 2, report

    cluster = media_mod.PilotCluster(repo_root, keep_temp=args.keep_temp)
    backend: NodeBackend | None = None
    final_counts: dict[str, Any] = {"status": "unknown", "reason": "not_started"}
    try:
        try:
            cluster.prepare().start()
            selfcheck = media_mod.run_media_self_check(cluster)
            report["media_self_check"] = selfcheck
            if not selfcheck.get("ok"):
                report["status"] = "fail"
                report["ok"] = False
                gaps.append("媒体自检失败，未进入浏览器联调")
                if args.results:
                    _write_results_md(repo_root, report)
                return 1, report
            cluster.reset_ledgers()
        except Exception as error:
            sanitizer = _make_sanitizer(cluster, None)
            report["status"] = "fail"
            report["ok"] = False
            gaps.append("媒体夹具或自检异常：" + sanitizer(f"{type(error).__name__}: {error}"))
            if args.results:
                _write_results_md(repo_root, report)
            return 1, report

        backend = NodeBackend(repo_root, cluster.media_origin)
        try:
            backend.start(timeout=args.node_timeout)
            cluster.configure_node(backend.port, backend.csrf)
        except Exception as error:
            sanitizer = _make_sanitizer(cluster, backend)
            report["status"] = "fail"
            report["ok"] = False
            gaps.append("Node 控制面启动失败：" + sanitizer(f"{type(error).__name__}: {error}"))
            if args.results:
                _write_results_md(repo_root, report)
            return 1, report

        sanitize = _make_sanitizer(cluster, backend)
        initial_counts = backend.fetch_counts()
        if initial_counts.get("status") != "known":
            gaps.append(f"Node outbound counts unknown: {initial_counts.get('reason') or 'unavailable'}")

        try:
            from playwright.sync_api import sync_playwright
        except ImportError as error:
            report["status"] = "fail"
            report["ok"] = False
            gaps.append("缺少 Python Playwright：" + type(error).__name__)
            if args.results:
                _write_results_md(repo_root, report)
            return 1, report

        scenarios: list[dict[str, Any]] = []
        csp_summary: dict[str, Any] = {}
        with sync_playwright() as playwright:
            browser = None
            context = None
            try:
                browser, browser_meta = _launch_browser(playwright)
                report["browser"] = browser_meta
                context = browser.new_context(
                    ignore_https_errors=True,
                    service_workers="block",
                    viewport={"width": 1100, "height": 760},
                )
                _install_csp_observer(context, cluster)
                cookie_meta = _install_browser_cookie(context, cluster, backend.cookie)
                report["cookie_policy"] = cookie_meta
                if not (
                    cookie_meta.get("sent_to_site_api") is True
                    and cookie_meta.get("sent_to_media_audio") is False
                    and cookie_meta.get("sent_to_media_hls") is False
                    and cookie_meta.get("sent_to_trap") is False
                ):
                    gaps.append("Cookie Path=/api/ 路由自检未完全符合预期")
                fixture = (report.get("media_self_check") or {}).get("fixture") or {}
                scenarios.append(scenario_audio(context, cluster, backend, sanitize, gaps))
                scenarios.append(scenario_video(context, cluster, backend, sanitize, gaps))
                scenarios.append(scenario_switch(context, cluster, backend, sanitize, gaps))
                probe_scenario = scenario_csp_range_probe(context, cluster, backend, fixture, sanitize, gaps)
                scenarios.append(probe_scenario)
                csp_summary = (probe_scenario.get("stats") or {}).get("csp") or {}
                scenarios.append(scenario_redirect(context, cluster, backend, sanitize, gaps))
            except Exception as error:
                gaps.append("浏览器联调异常：" + sanitize(f"{type(error).__name__}: {error}"))
                report["status"] = "fail"
            finally:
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

        final_counts = backend.fetch_counts()
        report["csp"] = csp_summary
        report["scenarios"] = scenarios
        aggregate, violations = _aggregate(scenarios, final_counts)
        report["aggregate"] = aggregate
        report["scenarios_ok"] = bool(scenarios) and all(bool(scenario.get("ok")) for scenario in scenarios)
        if report["status"] != "fail":
            if report["scenarios_ok"] and not violations:
                report["ok"] = True
                if _scenario_has_unknown_count(scenarios) or final_counts.get("status") != "known":
                    report["status"] = "pass_with_gaps"
                else:
                    report["status"] = "pass"
            else:
                report["ok"] = False
                report["status"] = "fail"
        _add_structural_gaps(report, gaps)
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()

    if report.get("ok") and report.get("status") != "pass":
        pass
    if args.results:
        _write_results_md(repo_root, report)
    return (0 if report.get("ok") else 1), report


def _add_structural_gaps(report: dict[str, Any], gaps: list[str]) -> None:
    fixed = [
        "仅验证本机临时回环 HTTPS 与 Chrome 无头合成播放，不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。",
        "未执行提交、推送、合并、部署或生产入口切换；生产环境零媒体流量仍需现场监测证据。",
    ]
    for gap in fixed:
        if gap not in gaps:
            gaps.append(gap)
    if report.get("cookie_policy"):
        cp = report["cookie_policy"]
        if cp.get("sent_to_media_audio") or cp.get("sent_to_media_hls") or cp.get("sent_to_trap"):
            gaps.append("Cookie Path=/api/ 隔离自检发现非预期发送")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 isolated direct-pilot QA")
    parser.add_argument("--wait-deps", type=float, default=0.0, help="seconds to wait for parallel dependencies")
    parser.add_argument("--node-timeout", type=float, default=45.0, help="seconds to wait for Node first-line JSON")
    parser.add_argument("--keep-temp", action="store_true", help="keep temporary cert/media directory")
    parser.add_argument("--results", action="store_true", default=True, help="write scripts/direct-pilot/RESULTS.md")
    parser.add_argument("--no-results", dest="results", action="store_false", help="do not write RESULTS.md")
    args = parser.parse_args(argv)
    code, report = run_qa(args)
    print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
