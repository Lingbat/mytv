#!/usr/bin/env python3
"""MyTV 0.17.2 formal compiled-pilot isolated real-Chrome chain.

This harness serves the already-built ``dist/pages-pilot`` page and assets
through a controlled loopback HTTP layer, forwards every ``/api/`` request to
``scripts/direct-pilot/formal_server.mjs <itemId>`` with
``x-pilot-origin=<loopback page origin>``, and observes one pre-registered
anonymous public HTTPS live stream in real Chrome for eight seconds.

The backend is launched per item and its first stdout line
``{port,cookie,csrf}`` is consumed from the process pipe only. It is never
printed, logged, placed in the page, or included in any report. Reports contain
only sanitized booleans, counters and the SHA-256 hashes of the already-built
public static artifacts that were served.
"""

from __future__ import annotations

import argparse
import collections
import hashlib
import http.client
import json
import mimetypes
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any

sys.dont_write_bytecode = True

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import formal_ui_qa as fui  # noqa: E402
import real_browser  # noqa: E402
import real_chain as rc  # noqa: E402
import real_live  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
DIST_ROOT = REPO_ROOT / "dist" / "pages-pilot"
FORMAL_SERVER_REL = Path("scripts/direct-pilot/formal_server.mjs")
SECONDS = rc.SECONDS
ALLOWED_KEYS = rc.ALLOWED_KEYS
PROVIDER_ID = rc.PROVIDER_ID
PROVIDER_REVISION = rc.PROVIDER_REVISION
SCOPE = rc.SCOPE
ENGINE = rc.ENGINE
FORMAT = rc.FORMAT
CHANNELS = rc.CHANNELS
SAFE_ENV_KEYS = ("PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "USER")
MAX_API_BODY = 2 * 1024 * 1024
API_PREFIX = "/api/"
SPA_PATHS = frozenset(set(fui.app_demo.SPA_PATHS) | {"/setup"})
COUNT_PATHS = frozenset({"/__pilot_counts", "/api/__pilot_counts"})
DENIED_STATIC_NAMES = frozenset({"_worker.js", "_headers", "_routes.json", "sw.js"})
SECURITY_HEADERS = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()"),
    ("Cross-Origin-Opener-Policy", "same-origin"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
)
REQUIRED_CSP_DIRECTIVES = frozenset(
    {"default-src", "script-src", "style-src", "img-src", "media-src", "connect-src", "object-src", "base-uri"}
)
ORIGIN_TOKEN_RE = re.compile(r"^https?://", re.I)
HTTPS_ORIGIN_RE = re.compile(r"^https://[A-Za-z0-9.\-:\[\]]+$")
ROUTE_NAMES = {
    "/api/admin/pilot-config": "api_pilot_config",
    "/api/admin/pilot-matrix": "api_pilot_matrix",
    "/api/me": "api_me",
    "/api/auth/setup-status": "api_setup_status",
    "/api/sync": "api_sync",
    "/api/v2/playback/plans": "api_plans",
    "/api/v2/playback/leases/renew": "api_renew",
    "/api/v2/playback/leases/stop": "api_stop",
}
STATIC_HASH_FILES = (
    "_worker.js",
    "_headers",
    "index.html",
    "assets/app.js",
    "assets/direct-pilot.js",
    "assets/vendor/hls.min.js",
)
FORBIDDEN_MEDIA_HEADERS = frozenset(
    {"authorization", "cookie", "proxy-authorization", "x-csrf-token", "referer"}
)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def formal_build_hashes(dist_root: Path = DIST_ROOT) -> dict[str, str]:
    """Return hashes for the exact built static artifacts served by this run."""
    result: dict[str, str] = {}
    for relative in STATIC_HASH_FILES:
        path = dist_root / relative
        if not path.is_file():
            raise rc.ChainRuntimeError("formal_build_missing")
        result[relative] = _sha256(path)
    return result


def artifact_fingerprint(repo_root: Path, dist_root: Path | None = None) -> dict[str, Any]:
    """Fingerprint the backend, every migration, and every built static asset."""
    repo_root = Path(repo_root)
    build_root = Path(dist_root) if dist_root is not None else (repo_root / "dist" / "pages-pilot")
    server = repo_root / FORMAL_SERVER_REL
    migrations_dir = repo_root / "migrations"
    if not server.is_file():
        raise rc.ChainRuntimeError("formal_server_missing")
    if not migrations_dir.is_dir():
        raise rc.ChainRuntimeError("formal_migrations_missing")
    if not build_root.is_dir():
        raise rc.ChainRuntimeError("formal_build_missing")
    build_files = sorted((path for path in build_root.rglob("*") if path.is_file()), key=lambda path: path.relative_to(build_root).as_posix())
    build_map = {path.relative_to(build_root).as_posix(): _sha256(path) for path in build_files}
    if any(name not in build_map for name in STATIC_HASH_FILES):
        raise rc.ChainRuntimeError("formal_build_missing")
    migration_files = sorted((path for path in migrations_dir.glob("*.sql") if path.is_file()), key=lambda path: path.name)
    if not migration_files:
        raise rc.ChainRuntimeError("formal_migrations_missing")
    migrations_map = {path.relative_to(repo_root).as_posix(): _sha256(path) for path in migration_files}
    formal_server = {FORMAL_SERVER_REL.as_posix(): _sha256(server)}
    manifest = {
        "formalServer": formal_server,
        "migrations": migrations_map,
        "buildAssets": build_map,
    }
    canonical = json.dumps(manifest, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return {
        "sha256": hashlib.sha256(canonical).hexdigest(),
        **manifest,
        "counts": {
            "formalServer": len(formal_server),
            "migrations": len(migrations_map),
            "buildAssets": len(build_map),
        },
    }


def fingerprint_digest_set(fingerprint: dict[str, Any]) -> set[str]:
    values = {fingerprint.get("sha256", "")}
    for group in ("formalServer", "migrations", "buildAssets"):
        values.update(str(value) for value in (fingerprint.get(group) or {}).values())
    return {value for value in values if isinstance(value, str) and len(value) == 64}


def _forbidden_media_header_names(headers: Any) -> tuple[str, ...]:
    if not isinstance(headers, dict):
        return ()
    found = sorted(
        {
            str(name).lower()
            for name in headers
            if str(name).lower() in FORBIDDEN_MEDIA_HEADERS
        }
    )
    return tuple(found)


def _canonical_https_origin(value: str) -> bool:
    if not isinstance(value, str) or not value or len(value) > 2048 or value != value.strip():
        return False
    if not HTTPS_ORIGIN_RE.fullmatch(value):
        return False
    try:
        parsed = urllib.parse.urlsplit(value)
    except ValueError:
        return False
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.query or parsed.fragment:
        return False
    return parsed.path in {"", "/"} and parsed.netloc and value == f"https://{parsed.netloc}"


def _parse_headers_csp(headers_text: str) -> str:
    if not isinstance(headers_text, str) or not headers_text.strip():
        raise rc.ChainRuntimeError("formal_headers_missing")
    matches = re.findall(r"(?im)^\s*Content-Security-Policy:\s*(.+?)\s*$", headers_text)
    if len(matches) != 1:
        raise rc.ChainRuntimeError("formal_csp_invalid")
    return matches[0].strip()


def build_formal_csp(headers_text: str, media_origin: str) -> str:
    """Take the formal compiled CSP and scope its origins to one item.

    The compiled ``_headers`` file is produced by the formal build and contains
    its exact directive set. For one isolated item, the harness preserves those
    directives while narrowing ``media-src`` and ``connect-src`` to the single
    selected, pinned media Origin. This is stricter than serving the multi-item
    production CSP unchanged and never broadens the build's policy.
    """
    if not _canonical_https_origin(media_origin):
        raise rc.ChainRuntimeError("invalid_media_origin")
    csp = _parse_headers_csp(headers_text)
    directives: list[tuple[str, list[str]]] = []
    seen: set[str] = set()
    for part in csp.split(";"):
        tokens = part.strip().split()
        if not tokens:
            continue
        name = tokens[0].lower()
        if name in seen:
            raise rc.ChainRuntimeError("formal_csp_duplicate_directive")
        seen.add(name)
        directives.append((name, tokens[1:]))
    if not REQUIRED_CSP_DIRECTIVES.issubset(seen):
        raise rc.ChainRuntimeError("formal_csp_incomplete")
    if any("*" in token for _name, tokens in directives for token in tokens):
        raise rc.ChainRuntimeError("formal_csp_wildcard")
    by_name = dict(directives)
    media_tokens = by_name["media-src"]
    connect_tokens = by_name["connect-src"]
    scheme_wildcards = {"*", "http:", "https:", "ws:", "wss:"}
    if any(token.lower() in scheme_wildcards for token in [*media_tokens, *connect_tokens]):
        raise rc.ChainRuntimeError("formal_csp_wildcard")
    media_origins = {token for token in media_tokens if token.lower().startswith("https://")}
    connect_origins = {token for token in connect_tokens if token.lower().startswith("https://")}
    if media_origin not in media_origins or media_origin not in connect_origins:
        raise rc.ChainRuntimeError("formal_csp_origin_missing")
    for other_name, tokens in directives:
        if other_name in {"media-src", "connect-src"}:
            continue
        if any(ORIGIN_TOKEN_RE.match(token) for token in tokens):
            raise rc.ChainRuntimeError("formal_csp_unexpected_origin")
    rebuilt: list[str] = []
    for name, tokens in directives:
        if name in {"media-src", "connect-src"}:
            narrowed = [token for token in tokens if not ORIGIN_TOKEN_RE.match(token)]
            if media_origin not in narrowed:
                narrowed.append(media_origin)
            rebuilt.append(f"{name} {' '.join(narrowed)}")
        else:
            rebuilt.append(f"{name} {' '.join(tokens)}".strip())
    result = "; ".join(rebuilt)
    if "*" in result or media_origin not in result:
        raise rc.ChainRuntimeError("formal_csp_invalid")
    return result


def evaluate_formal_csp(
    header: str,
    expected: str,
    media_origin: str,
    trap_origin: str,
) -> dict[str, Any]:
    directives: dict[str, list[str]] = {}
    for part in (header or "").split(";"):
        tokens = part.strip().split()
        if tokens:
            directives[tokens[0].lower()] = tokens[1:]
    all_origins = {
        token
        for tokens in directives.values()
        for token in tokens
        if ORIGIN_TOKEN_RE.match(token)
    }
    connect = directives.get("connect-src", [])
    media = directives.get("media-src", [])
    script = directives.get("script-src", [])

    def public_tokens(tokens: list[str], include_blob: bool = False) -> list[str]:
        roles = []
        for token in tokens:
            if token == "'self'":
                roles.append("self")
            elif token == media_origin:
                roles.append("media")
            elif token == "blob:" and include_blob:
                roles.append("blob")
            else:
                roles.append("other")
        return sorted(roles)

    checks = {
        "exact_header": header == expected,
        "no_wildcard": "*" not in (header or ""),
        "only_selected_origin": all_origins == {media_origin},
        "connect_src_exact": set(connect) == {"'self'", media_origin},
        "media_src_exact": set(media) == {"'self'", "blob:", media_origin},
        "no_trap_origin": trap_origin not in (header or ""),
        "object_src_none": directives.get("object-src") == ["'none'"],
        "base_uri_self": directives.get("base-uri") == ["'self'"],
        "frame_ancestors_none": directives.get("frame-ancestors") == ["'none'"],
        "form_action_self": directives.get("form-action") == ["'self'"],
        "script_src_no_unsafe_inline_or_eval": "'unsafe-inline'" not in script and "'unsafe-eval'" not in script,
    }
    return {
        "checks": checks,
        "script_src": [token for token in script if token in {"'self'", "'wasm-unsafe-eval'", "blob:"}],
        "connect_src_roles": public_tokens(connect),
        "media_src_roles": public_tokens(media, include_blob=True),
        "raw_header_present": bool(header),
    }


def classify_formal_request(
    url: str,
    method: str,
    headers: Any,
    *,
    site_origin: str,
    media_origin: str,
    resource_type: str = "",
    redirected: bool = False,
) -> tuple[str, str | None]:
    """Classify one browser request before egress.

    Local compiled assets and all ``/api/`` requests stay on the loopback site.
    Only the exact selected media Origin may leave the process, without query,
    redirect, credentials, or a non-GET/OPTIONS method. Unselected third-party
    image/font/stylesheet attempts from the formal page are blocked as render
    resources and never enter the media ledger; other external requests use the
    shared strict media classifier and therefore fail closed.
    """
    upper = str(method or "GET").upper()
    try:
        parsed = urllib.parse.urlsplit(url)
        origin = real_browser._attempt_origin(parsed)
    except Exception:
        return "media", "unapproved_origin"
    if origin == site_origin:
        try:
            decoded = urllib.parse.unquote(parsed.path or "/", errors="strict")
        except Exception:
            return "local_blocked", "invalid_target"
        if not decoded.startswith("/") or decoded.startswith("//"):
            return "local_blocked", "invalid_target"
        if decoded in COUNT_PATHS or decoded.startswith("/__pilot_counts/") or decoded.endswith("/__pilot_counts"):
            return "local_blocked", "counts_blocked"
        if decoded == "/p" or decoded.startswith("/p/"):
            return "local_blocked", "legacy_proxy_blocked"
        if decoded == "/sw.js":
            return "local_blocked", "sw_blocked"
        if redirected:
            return "local_blocked", "redirect_blocked"
        if decoded.startswith(API_PREFIX):
            return "local_api", None
        if real_browser._has_forbidden_query(url, parsed):
            return "local_blocked", "signed_url_forbidden"
        if upper in {"GET", "HEAD"}:
            return "local_asset", None
        return "local_blocked", "static_method_blocked"
    if origin == media_origin:
        classification, reason = real_browser._classify_cdp_request(
            url,
            upper,
            headers,
            target_origin=media_origin,
            local_origin=site_origin,
            redirected=redirected,
        )
        if classification == "media" and reason is None and _forbidden_media_header_names(headers):
            return "media", "credentials_forbidden"
        return classification, reason
    kind = str(resource_type or "").lower()
    if kind in {"image", "font", "stylesheet"} and upper in {"GET", "OPTIONS"}:
        return "third_party_render", "cross_origin_render_blocked"
    return real_browser._classify_cdp_request(
        url,
        upper,
        headers,
        target_origin=media_origin,
        local_origin=site_origin,
        redirected=redirected,
    )


def build_formal_node_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    source = os.environ if base_env is None else base_env
    env: dict[str, str] = {}
    for key in SAFE_ENV_KEYS:
        value = source.get(key)
        if isinstance(value, str) and value:
            env[key] = value
    env["NO_COLOR"] = "1"
    return env


class FormalNodeBackend:
    """One isolated formal_server.mjs process for exactly one item."""

    def __init__(self, repo_root: Path, item_id: str) -> None:
        if item_id not in ALLOWED_KEYS:
            raise rc.ChainRuntimeError("item_not_allowed")
        self.repo_root = Path(repo_root)
        self.item_id = item_id
        self.process: subprocess.Popen[str] | None = None
        self.port = 0
        self.cookie = ""
        self.csrf = ""

    def start(self, timeout: float = 60.0) -> None:
        node = shutil.which("node")
        if not node:
            raise rc.ChainRuntimeError("node_missing")
        server = self.repo_root / FORMAL_SERVER_REL
        if not server.is_file():
            raise rc.ChainRuntimeError("formal_server_missing")
        self.process = subprocess.Popen(
            [node, str(FORMAL_SERVER_REL), self.item_id],
            cwd=str(self.repo_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=build_formal_node_env(),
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

        reader = threading.Thread(target=read_first, name="formal-chain-startup", daemon=True)
        reader.start()
        try:
            line = first_line.get(timeout=timeout)
        except queue.Empty as error:
            self.stop()
            raise rc.ChainRuntimeError("formal_server_startup_timeout") from error
        if not line:
            self.stop()
            raise rc.ChainRuntimeError("formal_server_startup_failed")
        try:
            self.port, self.cookie, self.csrf = rc.parse_startup_line(line)
        except rc.ChainRuntimeError:
            self.stop()
            raise
        for stream, name in ((self.process.stdout, "formal-chain-stdout"), (self.process.stderr, "formal-chain-stderr")):
            if stream is not None:
                threading.Thread(target=self._drain, args=(stream,), name=name, daemon=True).start()

    @staticmethod
    def _drain(stream: Any) -> None:
        try:
            for _line in stream:
                pass
        except Exception:
            return

    def fetch_counts(self, timeout: float = 5.0) -> dict[str, Any]:
        if not self.port:
            return {"status": "unknown", "reason": "formal_server_not_started"}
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
            return {"status": "unknown", "reason": rc.safe_code(type(error).__name__, "request_error")}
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


def _safe_json_object(body: bytes) -> dict[str, Any] | None:
    try:
        value = json.loads(body.decode("utf-8"))
    except Exception:
        return None
    return value if isinstance(value, dict) else None


def _lease_ref_from(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    lease_id = value.get("id")
    generation = value.get("generation")
    if (
        isinstance(lease_id, str)
        and 0 < len(lease_id) <= 128
        and isinstance(generation, int)
        and not isinstance(generation, bool)
        and generation >= 1
    ):
        return {"id": lease_id, "generation": generation}
    return None


class FormalSite:
    """Loopback static host and controlled /api/ forwarder for one item."""

    def __init__(
        self,
        dist_root: Path,
        item: tuple[str, str],
        sample: rc.Sample,
        node_port: int,
        node_cookie: str,
        csrf: str,
        csp: str | None = None,
    ) -> None:
        self.dist_root = Path(dist_root).resolve()
        self.key, self.channel = item
        self.sample = sample
        self.node_port = node_port
        self.node_cookie = node_cookie
        self.csrf = csrf
        self.headers_text = (self.dist_root / "_headers").read_text(encoding="utf-8")
        self.csp = csp if csp is not None else build_formal_csp(self.headers_text, sample.media_origin)
        self.server: ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.site_origin = ""
        self.site_host = ""
        self.lock = threading.Lock()
        self.events: list[dict[str, Any]] = []
        self.local_blocked: collections.Counter[str] = collections.Counter()
        self.third_party_blocked: collections.Counter[str] = collections.Counter()
        self.api_calls: collections.Counter[str] = collections.Counter()
        self.served_paths: set[str] = set()
        self.plan_lease: dict[str, Any] | None = None
        self.stop_lease: dict[str, Any] | None = None
        self.config_summary: dict[str, Any] | None = None
        self.auth_summary: dict[str, Any] | None = None

    def start(self) -> None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), _FormalSiteHandler)
        server.daemon_threads = True
        server.allow_reuse_address = True
        server.site = self  # type: ignore[attr-defined]
        self.server = server
        port = int(server.server_port)
        self.site_origin = f"http://127.0.0.1:{port}"
        self.site_host = f"127.0.0.1:{port}"
        self.thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name="formal-chain-site",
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
        with self.lock:
            self.local_blocked[rc.safe_code(reason, "local_blocked")] += 1

    def note_third_party(self, resource_type: str) -> None:
        kind = rc.safe_code(str(resource_type or "").lower(), "other")
        if kind not in {"image", "font", "stylesheet", "other"}:
            kind = "other"
        with self.lock:
            self.third_party_blocked[kind] += 1

    def note_api_call(self, route: str) -> None:
        with self.lock:
            self.api_calls[rc.safe_code(route, "api_other")] += 1

    def note_event(self, event: dict[str, Any]) -> None:
        raw_method = str(event.get("method") or "").upper()
        method = raw_method if raw_method in {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"} else "OTHER"
        safe_event = {
            "method": method,
            "route": rc.safe_code(event.get("route"), "other"),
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

    def capture_config(self, body: bytes) -> None:
        payload = _safe_json_object(body)
        if payload is None:
            return
        live = payload.get("live")
        live_map = live if isinstance(live, dict) else {}
        with self.lock:
            self.config_summary = {
                "adminMatrix": payload.get("adminMatrix") is True,
                "hasLive": isinstance(live, dict),
                "itemMatches": live_map.get("itemId") == self.key,
                "mediaOriginMatches": live_map.get("mediaOrigin") == self.sample.media_origin,
                "urlSha256Matches": live_map.get("urlSha256") == self.sample.url_sha256,
            }

    def capture_auth(self, body: bytes) -> None:
        payload = _safe_json_object(body)
        if payload is None:
            return
        user = payload.get("user")
        role = user.get("role") if isinstance(user, dict) else ""
        token = payload.get("csrfToken")
        with self.lock:
            self.auth_summary = {
                "hasUser": isinstance(user, dict) and bool(user.get("id")),
                "role": rc.safe_code(role, "unknown"),
                "csrfPresent": isinstance(token, str) and bool(token),
                "csrfMatches": isinstance(token, str) and token == self.csrf,
            }

    def capture_plan(self, body: bytes) -> None:
        payload = _safe_json_object(body)
        if payload is None:
            return
        lease = _lease_ref_from(payload.get("lease"))
        if lease is not None:
            with self.lock:
                self.plan_lease = lease

    def capture_stop(self, body: bytes) -> None:
        payload = _safe_json_object(body)
        if payload is None:
            return
        lease = _lease_ref_from(payload.get("lease"))
        if lease is not None:
            with self.lock:
                self.stop_lease = lease

    def plan_lease_ref(self) -> dict[str, Any] | None:
        with self.lock:
            return dict(self.plan_lease) if self.plan_lease else None

    def plan_stop_match(self) -> bool:
        with self.lock:
            return bool(self.plan_lease and self.stop_lease and self.plan_lease == self.stop_lease)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            events = [dict(item) for item in self.events]
            blocked = dict(self.local_blocked)
            third = dict(self.third_party_blocked)
            calls = dict(self.api_calls)
            served = set(self.served_paths)
            config = dict(self.config_summary) if self.config_summary else None
            auth = dict(self.auth_summary) if self.auth_summary else None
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
            "local_blocked": {rc.safe_code(key, "other"): value for key, value in sorted(blocked.items())},
            "third_party_blocked": {rc.safe_code(key, "other"): value for key, value in sorted(third.items())},
            "api_calls": {rc.safe_code(key, "api_other"): value for key, value in sorted(calls.items())},
            "served_paths": sorted(served),
            "config": config,
            "auth": auth,
            "events": events,
        }


class _FormalSiteHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def site(self) -> FormalSite:
        return self.server.site  # type: ignore[attr-defined]

    def log_message(self, _format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._handle("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle("PATCH")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._handle("OPTIONS")

    def _handle(self, method: str) -> None:
        site = self.site
        raw_target = self.path or "/"
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_target):
            self._json(method, 400, "invalid_target", route="invalid_target")
            return
        try:
            parsed = urllib.parse.urlsplit(raw_target)
            decoded_path = urllib.parse.unquote(parsed.path or "/", errors="strict")
        except Exception:
            self._json(method, 400, "invalid_target", route="invalid_target")
            return
        raw_path = parsed.path or "/"
        if (
            not raw_path.startswith("/")
            or raw_path.startswith("//")
            or not decoded_path.startswith("/")
            or decoded_path.startswith("//")
            or "\\" in decoded_path
            or "\x00" in decoded_path
        ):
            self._json(method, 400, "invalid_target", route="invalid_target")
            return
        if (
            decoded_path in COUNT_PATHS
            or decoded_path.startswith("/__pilot_counts/")
            or decoded_path.endswith("/__pilot_counts")
        ):
            self._json(method, 404, "not_found", route="counts_blocked")
            return
        if decoded_path == "/p" or decoded_path.startswith("/p/"):
            self._json(method, 410, "legacy_proxy_disabled", route="legacy_proxy")
            return
        if decoded_path == "/sw.js":
            self._json(method, 404, "not_found", route="sw_blocked")
            return
        if decoded_path.startswith(API_PREFIX):
            if raw_path != decoded_path or not raw_path.startswith(API_PREFIX):
                self._json(method, 400, "invalid_target", route="invalid_target")
                return
            self._forward_api(method, raw_target)
            return
        if method not in {"GET", "HEAD"}:
            self._json(method, 405, "method_not_allowed", route="static_not_forwarded", allow="GET")
            return
        if parsed.query or "?" in raw_target or real_browser.ENCODED_QUERY_PATTERN.search(raw_target):
            self._json(method, 400, "query_forbidden", route="query_blocked")
            return
        if decoded_path in SPA_PATHS:
            self._serve_file(method, site.dist_root / "index.html", "text/html; charset=utf-8", route="page", served_path=decoded_path)
            return
        local = self._static_file(decoded_path)
        if local is None:
            self._json(method, 404, "not_found", route="not_found")
            return
        self._serve_file(method, local, self._mime(local), route="static_asset", served_path=decoded_path)

    def _static_file(self, decoded_path: str) -> Path | None:
        site = self.site
        relative = decoded_path.lstrip("/")
        if not relative or "\x00" in relative or "\\" in relative:
            return None
        parts = [part for part in relative.split("/") if part]
        if any(part in {".", ".."} or part.startswith(".") for part in parts):
            return None
        candidate = (site.dist_root / relative).resolve()
        try:
            candidate.relative_to(site.dist_root)
        except ValueError:
            return None
        if candidate.name in DENIED_STATIC_NAMES or not candidate.is_file():
            return None
        return candidate

    @staticmethod
    def _mime(path: Path) -> str:
        fixed = {
            ".js": "text/javascript; charset=utf-8",
            ".mjs": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".html": "text/html; charset=utf-8",
            ".svg": "image/svg+xml",
            ".json": "application/json; charset=utf-8",
            ".webmanifest": "application/manifest+json",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".ico": "image/x-icon",
            ".woff2": "font/woff2",
            ".txt": "text/plain; charset=utf-8",
        }
        return fixed.get(path.suffix.lower()) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"

    def _serve_file(
        self,
        method: str,
        path: Path,
        content_type: str,
        *,
        route: str,
        served_path: str,
    ) -> None:
        site = self.site
        try:
            body = path.read_bytes()
        except Exception:
            self._json(method, 404, "not_found", route="not_found")
            return
        with site.lock:
            site.served_paths.add(served_path)
        headers: list[tuple[str, str]] = [
            ("Content-Type", content_type),
            ("Cache-Control", "no-store"),
        ]
        self._write(method, 200, headers, body)
        site.note_event(
            {
                "method": method,
                "route": route,
                "status": 200,
                "request_bytes": 0,
                "response_bytes": len(body) if method != "HEAD" else 0,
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

    def _security_defaults(self) -> list[tuple[str, str]]:
        return [("Content-Security-Policy", self.site.csp), *SECURITY_HEADERS]

    def _write(self, method: str, status: int, headers: list[tuple[str, str]], body: bytes) -> int:
        lower_names = {name.lower() for name, _value in headers}
        combined = list(headers)
        for name, value in self._security_defaults():
            if name.lower() not in lower_names:
                combined.append((name, value))
        self.send_response(status)
        for name, value in combined:
            lower = name.lower()
            if lower in rc.HOP_BY_HOP or lower in {"content-length", "server", "date"}:
                continue
            self.send_header(name, value)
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
        body = json.dumps({"error": {"code": rc.safe_code(code, "error")}}, separators=(",", ":")).encode("utf-8")
        headers: list[tuple[str, str]] = [
            ("Content-Type", "application/json; charset=utf-8"),
            ("Cache-Control", "no-store"),
        ]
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

    def _forward_api(self, method: str, raw_target: str) -> None:
        site = self.site
        raw_path = urllib.parse.urlsplit(raw_target).path
        route = ROUTE_NAMES.get(raw_path, "api_other")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_API_BODY:
            self.close_connection = True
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
        site.note_api_call(route)
        conn = http.client.HTTPConnection("127.0.0.1", site.node_port, timeout=20)
        try:
            conn.putrequest(method, raw_target, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", self.headers.get("Host") or site.site_host)
            for name, value in self.headers.items():
                lower = name.lower()
                if lower in rc.HOP_BY_HOP or lower in {"host", "x-pilot-origin", "content-length"}:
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
                if lower in rc.HOP_BY_HOP or lower in {"content-length", "server", "date"}:
                    continue
                response_headers.append((name, value))
            leak_free = True
            if not (200 <= response.status < 300):
                text = response_body.decode("utf-8", "replace")
                secrets = (
                    site.sample.media_origin,
                    site.sample.entry_url,
                    site.sample.host,
                    site.sample.pinned_ip,
                    site.node_cookie,
                    site.csrf,
                    site.site_origin,
                )
                leak_free = not any(secret and secret in text for secret in secrets) and "mytv_session" not in text
            elif route == "api_plans":
                site.capture_plan(response_body)
            elif route == "api_stop":
                site.capture_stop(body)
            elif route == "api_pilot_config":
                site.capture_config(response_body)
            elif route == "api_me":
                site.capture_auth(response_body)
            if route == "api_stop" and not (200 <= response.status < 300):
                site.capture_stop(body)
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


MONITOR_INSTALL_JS = r"""() => {
  if (window.__formalChain) return true;
  const SAFE = /^[A-Za-z0-9_.:-]{1,64}$/;
  const state = {
    started_at: performance.now(),
    elapsed_ms: 0,
    first_frame: false,
    first_frame_ms: null,
    first_presented_at: null,
    playing: false,
    playing_ms: null,
    steady_delta: 0,
    progress_increments: 0,
    discontinuities: 0,
    last_ct: null,
    last_wall: null,
    max_time: 0,
    sample_count: 0,
    media_error_code: null,
  };
  let element = null;
  let timer = null;
  let poller = null;
  let frozen = false;
  const attached = new WeakSet();
  const now = () => performance.now();
  const elapsed = () => Math.round(now() - state.started_at);
  function currentEl() {
    return document.querySelector('#player-panel video') || document.querySelector('#video-player');
  }
  function currentTime() {
    return element && Number.isFinite(element.currentTime) ? element.currentTime : 0;
  }
  function srcKind(el) {
    const src = el && el.currentSrc ? String(el.currentSrc) : '';
    if (src.startsWith('blob:')) return 'blob';
    if (src.startsWith('https://')) return 'remote';
    if (src.startsWith('http://')) return 'loopback';
    return 'none';
  }
  function markFirstFrame() {
    if (state.first_frame || frozen) return;
    state.first_frame = true;
    state.first_frame_ms = elapsed();
    state.first_presented_at = now();
    state.last_ct = currentTime();
    state.last_wall = now();
  }
  function noteCt() {
    if (!state.first_frame || frozen) return;
    const ct = currentTime();
    const wall = now();
    if (ct > state.max_time) state.max_time = ct;
    if (state.last_ct === null) { state.last_ct = ct; state.last_wall = wall; return; }
    const dtWall = Math.max(0, (wall - state.last_wall) / 1000);
    const dCt = ct - state.last_ct;
    if (dCt > 0.005) {
      const jumpLimit = Math.max(0.8, dtWall * 3 + 0.25);
      if (dCt <= jumpLimit) {
        state.steady_delta += dCt;
        state.progress_increments += 1;
      } else {
        state.discontinuities += 1;
      }
    }
    state.last_ct = ct;
    state.last_wall = wall;
  }
  function attach() {
    const el = currentEl();
    if (!el) return;
    element = el;
    if (attached.has(el)) return;
    attached.add(el);
    try {
      el.addEventListener('playing', () => {
        if (!state.playing) {
          state.playing = true;
          state.playing_ms = elapsed();
        }
        if (!frozen) sample();
      });
      el.addEventListener('error', () => {
        state.media_error_code = el.error ? Number(el.error.code) : 1;
      });
    } catch (_) { /* observer is best effort */ }
    if (typeof el.requestVideoFrameCallback === 'function') {
      const onFrame = () => {
        if (frozen) return;
        if (!state.first_frame) markFirstFrame();
        try { el.requestVideoFrameCallback(onFrame); } catch (_) { /* ignore */ }
      };
      try { el.requestVideoFrameCallback(onFrame); } catch (_) { /* ignore */ }
    }
  }
  function sample() {
    if (frozen) return;
    state.elapsed_ms = elapsed();
    attach();
    if (!state.first_frame && state.playing && element && element.readyState >= 2 && element.videoWidth > 0) {
      markFirstFrame();
    }
    noteCt();
    state.sample_count += 1;
  }
  function readCsp() {
    const values = Array.isArray(window.__cspViolations) ? window.__cspViolations : [];
    return values.slice(-16).map((item) => ({
      directive: SAFE.test(String(item && item.directive || '')) ? String(item.directive) : 'unknown',
      blockedRole: SAFE.test(String(item && item.blockedRole || '')) ? String(item.blockedRole) : 'other',
    }));
  }
  function snapshot() {
    if (!frozen) sample();
    const presented = state.first_frame && state.first_presented_at !== null;
    const effective = presented ? Math.max(0, (now() - state.first_presented_at) / 1000) : 0;
    return {
      ready: true,
      fatal: null,
      elapsed_ms: elapsed(),
      first_frame: state.first_frame,
      first_frame_ms: state.first_frame_ms,
      playing: state.playing,
      playing_ms: state.playing_ms,
      effective_window_s: Number(effective.toFixed(3)),
      steady_delta_s: Number(state.steady_delta.toFixed(3)),
      progress_increments: state.progress_increments,
      discontinuities: state.discontinuities,
      paused: element ? Boolean(element.paused) : true,
      ready_state: element ? Number(element.readyState || 0) : 0,
      video_width: element ? Number(element.videoWidth || 0) : 0,
      current_time: Number(currentTime().toFixed(3)),
      current_src_kind: srcKind(element),
      media_error_code: state.media_error_code,
      hls_supported: Boolean(window.Hls && typeof window.Hls.isSupported === 'function' && window.Hls.isSupported()),
      fatal_error: state.media_error_code !== null,
      csp_violations: readCsp(),
      sample_count: state.sample_count,
    };
  }
  window.__formalChain = {
    reset() {
      frozen = false;
      state.started_at = now();
      state.elapsed_ms = 0;
      state.first_frame = false;
      state.first_frame_ms = null;
      state.first_presented_at = null;
      state.playing = false;
      state.playing_ms = null;
      state.steady_delta = 0;
      state.progress_increments = 0;
      state.discontinuities = 0;
      state.last_ct = null;
      state.last_wall = null;
      state.max_time = 0;
      state.sample_count = 0;
      state.media_error_code = null;
      attach();
      return true;
    },
    snapshot,
    freeze() {
      frozen = true;
      if (timer !== null) { clearInterval(timer); timer = null; }
      if (poller !== null) { clearInterval(poller); poller = null; }
      return snapshot();
    },
  };
  poller = setInterval(attach, 50);
  timer = setInterval(sample, 100);
  attach();
  return true;
}"""


UI_STATE_JS = r"""(itemId) => {
  const controls = document.querySelector('#direct-pilot-controls');
  const status = document.querySelector('#direct-pilot-status');
  const consent = document.querySelector('#direct-pilot-consent');
  const start = document.querySelector('#direct-pilot-start');
  const stop = document.querySelector('#direct-pilot-stop');
  const video = document.querySelector('#player-panel #video-player');
  const text = controls ? String(controls.innerText || '') : '';
  const statusText = status ? String(status.textContent || '') : '';
  return {
    controls_present: Boolean(controls),
    controls_visible: Boolean(controls && controls.getClientRects().length > 0),
    consent_present: Boolean(consent),
    consent_checked: Boolean(consent && consent.checked),
    consent_disabled: Boolean(consent && consent.disabled),
    start_present: Boolean(start),
    start_disabled: Boolean(!start || start.disabled),
    stop_present: Boolean(stop),
    stop_disabled: Boolean(!stop || stop.disabled),
    status_state: status && status.dataset && status.dataset.state ? String(status.dataset.state) : '',
    text_ip: text.includes('暴露当前网络 IP 地址'),
    text_no_fallback: text.includes('不会自动回退'),
    text_item: text.includes(String(itemId || '')),
    stop_confirmed: statusText.includes('已确认释放租约'),
    stop_unconfirmed: statusText.includes('服务端未确认释放租约'),
    video_present: Boolean(video),
    video_paused: video ? Boolean(video.paused) : null,
    video_ready_state: video ? Number(video.readyState || 0) : 0,
    video_width: video ? Number(video.videoWidth || 0) : 0,
  };
}"""


def install_formal_cookie(context: Any, site_origin: str, full_cookie: str) -> None:
    """Install the synthetic loopback session with the Worker's real cookie shape."""
    parsed = urllib.parse.urlsplit(site_origin)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
        raise rc.ChainRuntimeError("invalid_site_origin")
    name, sep, value = str(full_cookie).partition("=")
    if not sep or not name or not value or any(ch in full_cookie for ch in "\r\n\x00;"):
        raise rc.ChainRuntimeError("invalid_session_cookie")
    context.add_cookies(
        [
            {
                "name": name,
                "value": value,
                "domain": "127.0.0.1",
                "path": "/",
                "secure": False,
                "httpOnly": True,
                "sameSite": "Lax",
            }
        ]
    )


def formal_cookie_scope(
    context: Any,
    site_origin: str,
    media_origin: str,
    cookie_name: str,
) -> dict[str, Any]:
    api = context.cookies(site_origin + "/api/me")
    root = context.cookies(site_origin + "/")
    static = context.cookies(site_origin + "/assets/app.js")
    media = context.cookies(media_origin + "/")
    all_cookies = context.cookies()
    matching_all = [cookie for cookie in all_cookies if cookie.get("name") == cookie_name]
    matching_root = [cookie for cookie in root if cookie.get("name") == cookie_name]
    cookie = matching_root[0] if len(matching_root) == 1 else {}
    same_site_raw = cookie.get("sameSite")
    same_site = same_site_raw if same_site_raw in {"Strict", "Lax", "None"} else "unknown"
    return {
        "installed_once": len(matching_all) == 1 and len(matching_root) == 1,
        "path": "/" if cookie.get("path") == "/" else "other",
        "path_is_root": cookie.get("path") == "/",
        "httpOnly": bool(cookie.get("httpOnly")),
        "sameSite": same_site,
        "sent_to_site_root": any(item.get("name") == cookie_name for item in root),
        "sent_to_site_api": any(item.get("name") == cookie_name for item in api),
        "sent_to_site_static": any(item.get("name") == cookie_name for item in static),
        "sent_to_media": any(item.get("name") == cookie_name for item in media),
    }


def _ui_state(page: Any, item_id: str) -> dict[str, Any]:
    try:
        raw = page.evaluate(UI_STATE_JS, item_id)
    except Exception as error:
        raise rc.ChainRuntimeError("formal_ui_state_failed") from error
    if not isinstance(raw, dict):
        raise rc.ChainRuntimeError("formal_ui_state_invalid")
    state = rc.safe_code(raw.get("status_state"), "unknown")
    return {
        "controls_present": bool(raw.get("controls_present")),
        "controls_visible": bool(raw.get("controls_visible")),
        "consent_present": bool(raw.get("consent_present")),
        "consent_checked": bool(raw.get("consent_checked")),
        "consent_disabled": bool(raw.get("consent_disabled")),
        "start_present": bool(raw.get("start_present")),
        "start_disabled": bool(raw.get("start_disabled")),
        "stop_present": bool(raw.get("stop_present")),
        "stop_disabled": bool(raw.get("stop_disabled")),
        "status_state": state,
        "text_ip": bool(raw.get("text_ip")),
        "text_no_fallback": bool(raw.get("text_no_fallback")),
        "text_item": bool(raw.get("text_item")),
        "stop_confirmed": bool(raw.get("stop_confirmed")),
        "stop_unconfirmed": bool(raw.get("stop_unconfirmed")),
        "video_present": bool(raw.get("video_present")),
        "video_paused": raw.get("video_paused") if isinstance(raw.get("video_paused"), bool) else None,
        "video_ready_state": int(raw.get("video_ready_state") or 0),
        "video_width": int(raw.get("video_width") or 0),
    }


def _merge_playback_state(raw_snapshot: Any, ui: dict[str, Any]) -> dict[str, Any]:
    snapshot = rc._normalize_page_snapshot(raw_snapshot)
    status = ui.get("status_state")
    playing = status == "playing"
    settled = status in {"playing", "error"}
    if not snapshot["playing"] and playing:
        snapshot["playing"] = True
    snapshot["play_settled"] = settled
    snapshot["play_ok"] = playing
    if not playing and settled:
        snapshot["play_error_code"] = "ui_playback_error"
    else:
        snapshot["play_error_code"] = None
    snapshot["fatal_error"] = (
        snapshot["media_error_code"] is not None
        or snapshot.get("fatal") is not None
        or (settled and not playing)
    )
    return snapshot


def evaluate_formal_checks(
    *,
    playback: dict[str, Any],
    node_counts_ok: bool,
    plans_ok: bool,
    stop_ok: bool,
    plan_stop_lease_match: bool,
    quiet_ok: bool,
    anonymous_plan_ok: bool,
    csrf_missing_ok: bool,
    cross_origin_api_ok: bool,
    post_stop_renew_ok: bool,
    anonymous_media_ok: bool,
    forbidden_media_headers_ok: bool,
    cookie_ok: bool,
    csp_ok: bool,
    legacy_proxy_ok: bool,
    legacy_browser_ok: bool,
    counts_blocked_ok: bool,
    service_worker_blocked: bool,
    compiled_assets_ok: bool,
    config_ok: bool,
    admin_matrix_enabled: bool,
    auth_admin_csrf_ok: bool,
    ui_consent_ok: bool,
    ui_copy_ok: bool,
    ui_play_ok: bool,
    ui_stop_confirmed: bool,
    no_playback_csp_violation: bool,
    negative_leak_free: bool,
    no_page_errors: bool,
) -> dict[str, bool]:
    return {
        "sample_eligible": True,
        **{f"playback_{name}": bool(value) for name, value in playback.get("checks", {}).items()},
        "node_counts_zero": bool(node_counts_ok),
        "authorization_plan_ok": bool(plans_ok),
        "lease_stop_ok": bool(stop_ok),
        "plan_stop_lease_match": bool(plan_stop_lease_match),
        "stop_quiet": bool(quiet_ok),
        "anonymous_plan_rejected": bool(anonymous_plan_ok),
        "csrf_missing_rejected": bool(csrf_missing_ok),
        "cross_origin_api_rejected": bool(cross_origin_api_ok),
        "post_stop_renew_rejected": bool(post_stop_renew_ok),
        "anonymous_media_no_credentials": bool(anonymous_media_ok),
        "media_forbidden_headers_zero": bool(forbidden_media_headers_ok),
        "cookie_formal_scope": bool(cookie_ok),
        "csp_exact": bool(csp_ok),
        "legacy_proxy_site_410": bool(legacy_proxy_ok),
        "legacy_proxy_browser_blocked": bool(legacy_browser_ok),
        "counts_endpoint_blocked": bool(counts_blocked_ok),
        "service_worker_blocked": bool(service_worker_blocked),
        "compiled_assets_served": bool(compiled_assets_ok),
        "formal_config_matches": bool(config_ok),
        "formal_admin_matrix_enabled": bool(admin_matrix_enabled),
        "formal_auth_admin_csrf": bool(auth_admin_csrf_ok),
        "ui_consent_gate": bool(ui_consent_ok),
        "ui_consent_copy": bool(ui_copy_ok),
        "ui_playback_state_ok": bool(ui_play_ok),
        "ui_stop_confirmed": bool(ui_stop_confirmed),
        "no_playback_csp_violation": bool(no_playback_csp_violation),
        "negative_responses_leak_free": bool(negative_leak_free),
        "no_page_errors": bool(no_page_errors),
    }


def formal_report_sanitized(
    payload: Any,
    secrets: tuple[str, ...],
    allowed_hashes: set[str] | None = None,
) -> bool:
    """Use the shared sanitizer while allowing only public build SHA-256 values."""
    allowed = allowed_hashes or set()
    if not allowed:
        return rc.report_sanitized(payload, secrets)
    replacements: dict[str, str] = {value: "buildhash" for value in allowed if isinstance(value, str) and len(value) == 64}
    text = json.dumps(payload, ensure_ascii=True, sort_keys=True)
    for digest, replacement in replacements.items():
        text = text.replace(digest, replacement)
    try:
        scrubbed = json.loads(text)
    except Exception:
        return False
    return rc.report_sanitized(scrubbed, secrets)


def _connect_formal_csp(origin_holder: Any, context: Any) -> None:
    try:
        fui.qa._install_csp_observer(context, origin_holder)
    except Exception as error:
        raise rc.ChainRuntimeError("csp_observer_failed") from error


def _wait_until(predicate: Any, label: str, timeout: float = 10.0, page: Any = None) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        if page is not None:
            page.wait_for_timeout(50)
        else:
            time.sleep(0.05)
    raise rc.ChainRuntimeError(label)


def run_item(
    sync_playwright: Any,
    repo_root: Path,
    item: tuple[str, str],
    targets: dict[str, str | None],
    dist_root: Path | None = None,
) -> dict[str, Any]:
    sample, failure = rc.resolve_sample(item, targets)
    if failure:
        return failure
    assert sample is not None
    key, channel = item
    build_root = Path(dist_root) if dist_root is not None else (Path(repo_root) / "dist" / "pages-pilot")
    try:
        csp = build_formal_csp((build_root / "_headers").read_text(encoding="utf-8"), sample.media_origin)
    except Exception as error:
        code = error.code if isinstance(error, rc.ChainRuntimeError) else "formal_build_invalid"
        return {**rc._result_skeleton(item), "status": "environment_unavailable", "reason": code}

    result = rc._result_skeleton(item)
    node = FormalNodeBackend(repo_root, key)
    site: FormalSite | None = None
    trap: rc.TrapOrigin | None = None
    browser = None
    context = None
    secrets: tuple[str, ...] = ()
    lease_id_for_sanitize = ""
    try:
        node.start()
        counts_before = node.fetch_counts()
        site = FormalSite(build_root, item, sample, node.port, node.cookie, node.csrf, csp)
        site.start()
        trap = rc.TrapOrigin()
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
        request_ledgers: dict[str, Any] = {}
        target_ledgers: dict[str, Any] = {}
        target_methods: dict[str, str] = {}
        media_credential_attempts = 0
        media_forbidden_header_attempts = 0
        forbidden_header_counts: collections.Counter[str] = collections.Counter()

        with sync_playwright() as playwright:
            try:
                browser = rc._launch_browser(playwright, sample)
            except Exception as error:
                raise rc.ChainRuntimeError("chrome_unavailable") from error
            try:
                context = browser.new_context(
                    ignore_https_errors=False,
                    service_workers="block",
                    java_script_enabled=True,
                    accept_downloads=False,
                    permissions=[],
                    viewport={"width": 1280, "height": 900},
                    bypass_csp=False,
                )
                _connect_formal_csp(
                    SimpleNamespace(
                        site_origin=site.site_origin,
                        media_origin=sample.media_origin,
                        trap_origin=trap.origin,
                    ),
                    context,
                )
                install_formal_cookie(context, site.site_origin, node.cookie)
                blocked_websockets: list[str] = []
                if hasattr(context, "route_web_socket"):
                    def block_websocket(socket: Any) -> None:
                        blocked_websockets.append("websocket")
                        try:
                            socket.close(code=1008, reason="blocked_by_formal_chain")
                        except Exception:
                            pass
                    context.route_web_socket("**/*", block_websocket)
                page = context.new_page()
                page.set_default_timeout(15000)
                page_errors: list[str] = []
                console_errors = [0]

                def on_page_error(error: Any) -> None:
                    page_errors.append(rc.safe_code(getattr(error, "name", ""), "page_error"))

                def on_console(message: Any) -> None:
                    if getattr(message, "type", "") == "error":
                        console_errors[0] += 1

                page.on("pageerror", on_page_error)
                page.on("console", on_console)
                cdp = context.new_cdp_session(page)

                def paused(event: dict[str, Any]) -> None:
                    nonlocal media_credential_attempts, media_forbidden_header_attempts
                    request = event.get("request") or {}
                    request_url = str(request.get("url") or "")
                    method = str(request.get("method") or "GET").upper()
                    resource_type = str(event.get("resourceType") or "")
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
                                media_ledger.note_redirect()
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
                    classification, reason = classify_formal_request(
                        request_url,
                        method,
                        request.get("headers"),
                        site_origin=site.site_origin,
                        media_origin=sample.media_origin,
                        resource_type=resource_type,
                        redirected=bool(event.get("redirectedRequestId")),
                    )
                    if classification in {"local_asset", "local_api"}:
                        try:
                            cdp.send("Fetch.continueRequest", {"requestId": request_id})
                        except Exception:
                            pass
                        return
                    if classification == "third_party_render":
                        site.note_third_party(resource_type)
                        try:
                            cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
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
                    forbidden_headers = _forbidden_media_header_names(request.get("headers"))
                    if real_browser._has_credential_header(request.get("headers")) or forbidden_headers:
                        media_credential_attempts += 1
                    if forbidden_headers:
                        media_forbidden_header_attempts += 1
                        for header_name in forbidden_headers:
                            forbidden_header_counts[header_name] += 1
                        if reason is None:
                            reason = "credentials_forbidden"
                    media_ledger.note_attempt(request_url, method)
                    if reason:
                        media_ledger.block(reason)
                        try:
                            cdp.send("Fetch.failRequest", {"requestId": request_id, "errorReason": "BlockedByClient"})
                        except Exception:
                            pass
                    else:
                        media_ledger.allow()
                        request_ledgers[request_id] = media_ledger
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
                    ledger = request_ledgers.get(request_id) or media_ledger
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
                    response = page.goto(site.site_origin + "/live", wait_until="domcontentloaded", timeout=20000)
                except Exception as error:
                    raise rc.ChainRuntimeError("formal_page_load_failed") from error
                if response is None or response.status != 200:
                    raise rc.ChainRuntimeError("formal_page_load_failed")
                csp_header = response.headers.get("content-security-policy") or ""
                try:
                    fui.app_demo.wait_app_ready(page)
                    page.wait_for_selector("#player-panel #video-player", state="attached", timeout=10000)
                    page.wait_for_selector("#direct-pilot-controls", state="visible", timeout=10000)
                except Exception as error:
                    raise rc.ChainRuntimeError("formal_live_controls_missing") from error
                _wait_until(
                    lambda: site.snapshot()["config"] is not None and site.snapshot()["auth"] is not None,
                    "formal_api_context_missing",
                    timeout=5.0,
                    page=page,
                )
                cookie_name = node.cookie.split("=", 1)[0]
                cookie_summary = formal_cookie_scope(context, site.site_origin, sample.media_origin, cookie_name)
                ui_before = _ui_state(page, key)
                plans_before_consent = site.snapshot()["api_calls"].get("api_plans", 0)
                page.evaluate(MONITOR_INSTALL_JS)
                try:
                    page.locator("#direct-pilot-consent").check(timeout=5000)
                except Exception as error:
                    raise rc.ChainRuntimeError("ui_consent_failed") from error
                _wait_until(
                    lambda: not _ui_state(page, key)["start_disabled"],
                    "ui_start_disabled_after_consent",
                    timeout=5.0,
                    page=page,
                )
                ui_after_consent = _ui_state(page, key)
                page.evaluate("() => { if (!window.__formalChain) throw new Error('monitor_missing'); window.__formalChain.reset(); return true; }")
                wall_start = time.monotonic()
                try:
                    page.locator("#direct-pilot-start").click(timeout=5000)
                except Exception as error:
                    raise rc.ChainRuntimeError("ui_start_failed") from error
                while True:
                    remaining = SECONDS - (time.monotonic() - wall_start)
                    if remaining <= 0:
                        break
                    page.wait_for_timeout(max(1, min(100, int(remaining * 1000))))
                elapsed_s = time.monotonic() - wall_start
                ui_8s = _ui_state(page, key)
                try:
                    raw_snapshot = page.evaluate("() => window.__formalChain.snapshot()")
                except Exception as error:
                    raise rc.ChainRuntimeError("formal_monitor_snapshot_failed") from error
                snapshot_8s = _merge_playback_state(raw_snapshot, ui_8s)
                ledger_8s = media_ledger.snapshot()
                playback = rc.evaluate_playback(snapshot_8s, ledger_8s, elapsed_s, SECONDS)

                stop_clicked = False
                if ui_8s["stop_present"] and not ui_8s["stop_disabled"]:
                    try:
                        page.locator("#direct-pilot-stop").click(timeout=5000)
                        stop_clicked = True
                    except Exception:
                        stop_clicked = False
                ui_stop = ui_8s
                if stop_clicked:
                    stop_deadline = time.monotonic() + 10.0
                    while time.monotonic() < stop_deadline:
                        ui_stop = _ui_state(page, key)
                        if ui_stop["stop_confirmed"] or ui_stop["stop_unconfirmed"]:
                            break
                        page.wait_for_timeout(50)
                stop_ok = bool(ui_stop.get("stop_confirmed"))
                page.wait_for_timeout(550)
                page.wait_for_timeout(400)
                page.wait_for_timeout(50)
                ui_quiet = _ui_state(page, key)
                paused_after = bool(ui_quiet.get("video_paused"))
                try:
                    page.evaluate("() => window.__formalChain.freeze()")
                except Exception:
                    pass
                media_ledger.freeze()
                ledger_final = media_ledger.snapshot()
                quiet_delta, quiet_ok = rc.evaluate_quiet(ledger_8s, ledger_final, paused_after, stop_ok)

                plan_body = b"{}"
                anon_status, _anon_headers, anon_body = rc.http_request(
                    site.site_origin,
                    "POST",
                    "/api/v2/playback/plans",
                    {"Origin": site.site_origin, "Content-Type": "application/json"},
                    plan_body,
                )
                anonymous_summary = {"status": anon_status, **rc.negative_response(anon_body, secrets)}
                anonymous_ok = (
                    anon_status in {401, 403}
                    and anonymous_summary["leak_free"]
                    and not anonymous_summary["contains_lease"]
                    and not anonymous_summary["contains_target"]
                )
                csrf_status, _csrf_headers, csrf_body = rc.http_request(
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
                csrf_summary = {"status": csrf_status, **rc.negative_response(csrf_body, secrets)}
                csrf_missing_ok = (
                    csrf_status in {401, 403}
                    and csrf_summary["leak_free"]
                    and not csrf_summary["contains_lease"]
                    and not csrf_summary["contains_target"]
                )
                cross_status, _cross_headers, cross_body = rc.http_request(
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
                cross_api_summary = {"status": cross_status, **rc.negative_response(cross_body, secrets)}
                cross_origin_api_ok = (
                    cross_status == 403
                    and cross_api_summary["error_code"] in {"bad_origin", "csrf_invalid"}
                    and cross_api_summary["leak_free"]
                    and not cross_api_summary["contains_lease"]
                    and not cross_api_summary["contains_target"]
                )
                lease_ref = site.plan_lease_ref()
                post_stop_summary: dict[str, Any]
                if lease_ref is not None:
                    lease_id = str(lease_ref.get("id") or "")
                    lease_id_for_sanitize = lease_id
                    renew_secrets = secrets + ((lease_id,) if lease_id else ())
                    post_stop_status, _ps_headers, post_stop_body = rc.http_request(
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
                    post_stop_summary = {"status": post_stop_status, **rc.negative_response(post_stop_body, renew_secrets)}
                    post_stop_renew_ok = (
                        post_stop_status in {403, 404, 409}
                        and post_stop_summary["leak_free"]
                        and not post_stop_summary["contains_lease"]
                    )
                else:
                    post_stop_summary = {"status": 0, "error_code": "lease_ref_missing", "leak_free": True}
                    post_stop_renew_ok = False
                legacy_status, _legacy_headers, legacy_body = rc.http_request(
                    site.site_origin,
                    "GET",
                    "/p/formal-legacy-probe",
                )
                legacy_summary = {"status": legacy_status, **rc.negative_response(legacy_body, secrets)}
                legacy_direct_ok = (
                    legacy_status == 410
                    and legacy_summary["leak_free"]
                    and not legacy_summary["contains_attempts"]
                )
                site_counts_status, _counts_headers, counts_body = rc.http_request(
                    site.site_origin,
                    "GET",
                    "/__pilot_counts",
                )
                site_counts_summary = {"status": site_counts_status, **rc.negative_response(counts_body, secrets)}
                site_counts_blocked_ok = site_counts_status == 404 and not site_counts_summary["contains_attempts"]
                sw_status, _sw_headers, sw_body = rc.http_request(site.site_origin, "GET", "/sw.js")
                sw_summary = {"status": sw_status, **rc.negative_response(sw_body, secrets)}
                sw_route_ok = sw_status == 404 and sw_summary["leak_free"]

                local_before = sum(site.snapshot()["local_blocked"].values())
                try:
                    legacy_browser = page.evaluate(
                        """async (path) => {
                          try {
                            await fetch(path, {credentials: 'omit', cache: 'no-store'});
                            return {blocked: false};
                          } catch (_) {
                            return {blocked: true};
                          }
                        }""",
                        "/p/formal-legacy-probe",
                    )
                except Exception:
                    legacy_browser = {"blocked": False}
                page.wait_for_timeout(150)
                local_after = sum(site.snapshot()["local_blocked"].values())
                legacy_browser_ok = bool(isinstance(legacy_browser, dict) and legacy_browser.get("blocked")) and local_after > local_before
                try:
                    sw_state = fui.app_demo.service_worker_state(page)
                except Exception:
                    sw_state = {"available": False, "controller": False, "registrations": 1}
                service_worker_ok = (
                    sw_route_ok
                    and not bool(sw_state.get("controller"))
                    and int(sw_state.get("registrations") or 0) == 0
                )
                counts_after = node.fetch_counts()
                node_counts_summary, node_counts_ok = rc.evaluate_node_counts(counts_before, counts_after)
                site_data = site.snapshot()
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
                me_ok_events = [
                    event
                    for event in events
                    if event["route"] == "api_me"
                    and event["status"] == 200
                    and event["forwarded"]
                    and event["has_cookie"]
                ]
                config_events = [
                    event
                    for event in events
                    if event["route"] == "api_pilot_config"
                    and 200 <= event["status"] < 300
                    and event["forwarded"]
                ]
                config_data = site_data.get("config") or {}
                auth_data = site_data.get("auth") or {}
                config_ok = bool(
                    config_events
                    and config_data.get("hasLive")
                    and config_data.get("itemMatches")
                    and config_data.get("mediaOriginMatches")
                    and config_data.get("urlSha256Matches")
                )
                admin_matrix_enabled = bool(config_data.get("adminMatrix"))
                auth_admin_csrf_ok = bool(
                    me_ok_events
                    and auth_data.get("hasUser")
                    and auth_data.get("role") == "admin"
                    and auth_data.get("csrfPresent")
                    and auth_data.get("csrfMatches")
                )
                static_events = [event for event in events if event["route"] in {"page", "static_asset"}]
                same_site_static_cookie_present = bool(static_events) and all(event["has_cookie"] for event in static_events)
                api_cookie_present = bool(me_ok_events) and all(event["has_cookie"] for event in me_ok_events + plans_ok_events + stop_ok_events)
                cookie_ok = (
                    bool(cookie_summary.get("installed_once"))
                    and cookie_summary.get("path_is_root") is True
                    and bool(cookie_summary.get("httpOnly"))
                    and cookie_summary.get("sameSite") == "Lax"
                    and bool(cookie_summary.get("sent_to_site_root"))
                    and bool(cookie_summary.get("sent_to_site_api"))
                    and bool(cookie_summary.get("sent_to_site_static"))
                    and not cookie_summary.get("sent_to_media")
                    and same_site_static_cookie_present
                    and api_cookie_present
                )
                anonymous_media_ok = (
                    media_credential_attempts == 0
                    and media_forbidden_header_attempts == 0
                    and not cookie_summary.get("sent_to_media")
                    and int(ledger_8s.get("cors_rejected") or 0) == 0
                )
                forbidden_media_headers_ok = (
                    media_forbidden_header_attempts == 0
                    and media_credential_attempts == 0
                    and not dict(ledger_8s.get("policy_blocks") or {}).get("credentials_forbidden")
                )
                csp_eval = evaluate_formal_csp(csp_header, site.csp, sample.media_origin, trap.origin)
                csp_ok = all(csp_eval["checks"].values())
                served = set(site_data.get("served_paths") or [])
                compiled_assets_ok = (
                    "/live" in served
                    and "/assets/app.js" in served
                    and "/assets/direct-pilot.js" in served
                    and "/assets/vendor/hls.min.js" in served
                )
                ui_consent_ok = bool(
                    not ui_before.get("consent_checked")
                    and ui_before.get("start_disabled")
                    and plans_before_consent == 0
                    and ui_after_consent.get("consent_checked")
                    and not ui_after_consent.get("start_disabled")
                )
                ui_copy_ok = bool(
                    ui_before.get("text_ip")
                    and ui_before.get("text_no_fallback")
                    and ui_before.get("text_item")
                )
                ui_play_ok = ui_8s.get("status_state") == "playing"
                ui_stop_confirmed = bool(ui_stop.get("stop_confirmed"))
                no_playback_csp_violation = len(snapshot_8s.get("csp_violations") or []) == 0
                negative_leak_free = all(
                    bool(item_summary.get("leak_free"))
                    for item_summary in (
                        anonymous_summary,
                        csrf_summary,
                        cross_api_summary,
                        post_stop_summary,
                        legacy_summary,
                    )
                )
                no_page_errors = not page_errors and not blocked_websockets
                plan_stop_lease_match = site.plan_stop_match()
                checks = evaluate_formal_checks(
                    playback=playback,
                    node_counts_ok=node_counts_ok,
                    plans_ok=bool(plans_ok_events),
                    stop_ok=bool(stop_ok_events),
                    plan_stop_lease_match=plan_stop_lease_match,
                    quiet_ok=quiet_ok,
                    anonymous_plan_ok=anonymous_ok,
                    csrf_missing_ok=csrf_missing_ok,
                    cross_origin_api_ok=cross_origin_api_ok,
                    post_stop_renew_ok=post_stop_renew_ok,
                    anonymous_media_ok=anonymous_media_ok,
                    forbidden_media_headers_ok=forbidden_media_headers_ok,
                    cookie_ok=cookie_ok,
                    csp_ok=csp_ok,
                    legacy_proxy_ok=legacy_direct_ok,
                    legacy_browser_ok=legacy_browser_ok,
                    counts_blocked_ok=site_counts_blocked_ok,
                    service_worker_blocked=service_worker_ok,
                    compiled_assets_ok=compiled_assets_ok,
                    config_ok=config_ok,
                    admin_matrix_enabled=admin_matrix_enabled,
                    auth_admin_csrf_ok=auth_admin_csrf_ok,
                    ui_consent_ok=ui_consent_ok,
                    ui_copy_ok=ui_copy_ok,
                    ui_play_ok=ui_play_ok,
                    ui_stop_confirmed=ui_stop_confirmed,
                    no_playback_csp_violation=no_playback_csp_violation,
                    negative_leak_free=negative_leak_free,
                    no_page_errors=no_page_errors,
                )
                passed = all(checks.values())
                failed_checks = [name for name, ok in checks.items() if not ok]
                if passed:
                    final_status = "ok"
                    final_reason = "formal_chain_playback_sustained"
                elif playback["status"] != "ok":
                    final_status = playback["status"]
                    final_reason = playback["reason"]
                else:
                    final_status = "not_playable"
                    final_reason = rc.safe_code(failed_checks[0] if failed_checks else "formal_check_failed", "formal_check_failed")
                ledger_public = {
                    "total": int(ledger_8s.get("total") or 0),
                    "sent": int(ledger_8s.get("sent") or 0),
                    "blocked": int(ledger_8s.get("blocked") or 0),
                    "by_type": {rc.safe_code(name, "other"): int(count) for name, count in (ledger_8s.get("by_type") or {}).items()},
                    "preflight": int(ledger_8s.get("preflight") or 0),
                    "responses": {rc.safe_code(name, "other"): int(count) for name, count in (ledger_8s.get("responses") or {}).items()},
                    "statuses": {rc.safe_code(name, "other"): int(count) for name, count in (ledger_8s.get("statuses") or {}).items()},
                    "failed": int(ledger_8s.get("failed") or 0),
                    "cors_rejected": int(ledger_8s.get("cors_rejected") or 0),
                }
                policy_public = {
                    "dns": "public",
                    "dns_pinned": True,
                    "pinned_ip_verified": int(ledger_8s.get("remote_ip_verified") or 0),
                    "pinned_ip_mismatch": int((ledger_8s.get("policy_blocks") or {}).get("pinned_ip_mismatch") or 0),
                    "redirects_blocked": int((ledger_8s.get("policy_blocks") or {}).get("redirect_blocked") or 0),
                    "signed_url_forbidden_blocks": int((ledger_8s.get("policy_blocks") or {}).get("signed_url_forbidden") or 0),
                    "credentials_forbidden": int((ledger_8s.get("policy_blocks") or {}).get("credentials_forbidden") or 0),
                    "forbidden_header_attempts": int(media_forbidden_header_attempts),
                    "forbidden_header_counts": {
                        rc.safe_code(name, "other"): int(count)
                        for name, count in sorted(forbidden_header_counts.items())
                    },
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
                    "reason": rc.safe_code(final_reason, "formal_check_failed"),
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
                        "stop_ok": bool(stop_ok),
                        "stop_clicked": bool(stop_clicked),
                        "paused_after_stop": bool(paused_after),
                        "quiet_sent_delta": int(quiet_delta),
                        "quiet_sent_8s": int(ledger_8s.get("sent") or 0),
                        "quiet_sent_final": int(ledger_final.get("sent") or 0),
                        "ui_status_state": rc.safe_code(ui_8s.get("status_state"), "unknown"),
                    },
                    "requests": {"media": ledger_public, "policy": policy_public},
                    "node_counts": node_counts_summary,
                    "formal_api": {
                        "config": config_data,
                        "auth": auth_data,
                        "plans_ok": len(plans_ok_events),
                        "stop_ok": len(stop_ok_events),
                        "renew_calls": int(site_data.get("api_calls", {}).get("api_renew", 0)),
                        "plan_stop_lease_match": bool(plan_stop_lease_match),
                        "anonymous_plan": anonymous_summary,
                        "csrf_missing": csrf_summary,
                        "cross_origin_api": cross_api_summary,
                        "post_stop_renew": post_stop_summary,
                    },
                    "site": {
                        "total": int(site_data["total"]),
                        "by_route": {rc.safe_code(name, "other"): int(count) for name, count in site_data["by_route"].items()},
                        "forwarded": int(site_data["forwarded"]),
                        "local_blocked": {rc.safe_code(name, "other"): int(count) for name, count in site_data["local_blocked"].items()},
                        "third_party_blocked": {rc.safe_code(name, "other"): int(count) for name, count in site_data["third_party_blocked"].items()},
                    },
                    "compiled_page": {
                        "index_live_served": "/live" in served,
                        "app_js_served": "/assets/app.js" in served,
                        "direct_pilot_js_served": "/assets/direct-pilot.js" in served,
                        "hls_js_served": "/assets/vendor/hls.min.js" in served,
                        "service_worker": {
                            "available": bool(sw_state.get("available")),
                            "controller": bool(sw_state.get("controller")),
                            "registrations": int(sw_state.get("registrations") or 0),
                        },
                        "sw_route_status": sw_summary["status"],
                    },
                    "legacy_proxy": {
                        "site_direct": legacy_summary,
                        "browser_blocked": bool(isinstance(legacy_browser, dict) and legacy_browser.get("blocked")),
                    },
                    "counts_endpoint": site_counts_summary,
                    "cookie": cookie_summary,
                    "csp": {
                        "checks": csp_eval["checks"],
                        "script_src": csp_eval["script_src"],
                        "connect_src_roles": csp_eval["connect_src_roles"],
                        "media_src_roles": csp_eval["media_src_roles"],
                        "raw_header_present": csp_eval["raw_header_present"],
                    },
                    "ui": {
                        "before_consent": {
                            "controls_visible": ui_before.get("controls_visible"),
                            "consent_checked": ui_before.get("consent_checked"),
                            "start_disabled": ui_before.get("start_disabled"),
                            "plans_before_consent": int(plans_before_consent),
                            "text_ip": ui_before.get("text_ip"),
                            "text_no_fallback": ui_before.get("text_no_fallback"),
                            "text_item": ui_before.get("text_item"),
                        },
                        "after_consent": {
                            "consent_checked": ui_after_consent.get("consent_checked"),
                            "start_disabled": ui_after_consent.get("start_disabled"),
                        },
                        "after_stop": {
                            "stop_confirmed": ui_stop.get("stop_confirmed"),
                            "stop_unconfirmed": ui_stop.get("stop_unconfirmed"),
                            "paused_after_stop": paused_after,
                        },
                    },
                    "page": {
                        "errors": len(page_errors),
                        "error_codes": page_errors[:8],
                        "console_errors": int(console_errors[0]),
                        "playback_csp_violations": len(snapshot_8s.get("csp_violations") or []),
                        "blocked_websockets": len(blocked_websockets),
                    },
                }
                sanitize_secrets = secrets + ((lease_id_for_sanitize,) if lease_id_for_sanitize else ())
                if not formal_report_sanitized(result, sanitize_secrets):
                    return rc._sample_failure(item, "not_playable", "report_sanitization_failed")
                return result
            finally:
                for resource in (context, browser):
                    if resource is not None:
                        try:
                            resource.close()
                        except Exception:
                            pass
    except rc.ChainRuntimeError as error:
        code = error.code
        env_codes = {"node_missing", "formal_server_missing", "chrome_unavailable", "playwright_missing"}
        return {
            **rc._result_skeleton(item),
            "status": "environment_unavailable" if code in env_codes else "not_playable",
            "reason": rc.safe_code(code, "formal_chain_error"),
        }
    except Exception as error:
        return {
            **rc._result_skeleton(item),
            "status": "not_playable",
            "reason": rc.safe_code(type(error).__name__, "formal_chain_error").lower(),
        }
    finally:
        if trap is not None:
            trap.stop()
        if site is not None:
            site.stop()
        node.stop()


def _scope(items: tuple[tuple[str, str], ...], fingerprint: dict[str, Any] | None = None) -> dict[str, Any]:
    scope: dict[str, Any] = {
        "schema": "mytv.formal-chain.v1",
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
        "build": "dist/pages-pilot",
        "backend": "formal_server.mjs",
        "apiMode": "api_forwarded",
        "mocks": False,
        "syntheticSession": True,
        "onlineLogin": False,
        "chromeServiceWorker": "blocked",
        "certificatePolicy": "strict_verify",
        "dnsPolicy": "single_resolution_public_pin",
    }
    if fingerprint is not None:
        scope["artifactFingerprint"] = fingerprint["sha256"]
        scope["artifactCounts"] = dict(fingerprint.get("counts") or {})
        scope["artifactFiles"] = {
            "formalServer": dict(fingerprint.get("formalServer") or {}),
            "migrations": dict(fingerprint.get("migrations") or {}),
            "buildAssets": dict(fingerprint.get("buildAssets") or {}),
        }
    return scope


def _environment_failure(repo_root: Path, items: tuple[tuple[str, str], ...]) -> tuple[str | None, dict[str, Any] | None]:
    if not shutil.which("node"):
        return "node_missing", None
    if not (repo_root / FORMAL_SERVER_REL).is_file():
        return "formal_server_missing", None
    try:
        fingerprint = artifact_fingerprint(repo_root, repo_root / "dist" / "pages-pilot")
        # Reuse the formal compiled-page preflight without rebuilding anything.
        fui.preflight()
    except Exception:
        return "formal_build_invalid", None
    return None, fingerprint


def run(repo_root: Path = REPO_ROOT) -> dict[str, Any]:
    repo_root = Path(repo_root)
    items = rc.registered_items()
    missing_dependency, fingerprint = _environment_failure(repo_root, items)
    results: list[dict[str, Any]] = []
    allowed_hashes = fingerprint_digest_set(fingerprint) if fingerprint else set()
    artifact_unchanged = True
    if missing_dependency:
        for key, channel in items:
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
            from playwright.sync_api import sync_playwright as sync_playwright_factory
        except Exception:
            sync_playwright_factory = None
        if sync_playwright_factory is None:
            for key, channel in items:
                results.append(
                    {
                        "key": key,
                        "itemId": key,
                        "channel": channel,
                        "status": "environment_unavailable",
                        "reason": "playwright_missing",
                        "passed": False,
                        "checks": {"dependencies_available": False},
                    }
                )
        else:
            try:
                targets = real_live._resolve_targets(real_live.DEFAULT_SOURCE)
            except Exception:
                targets = {}
            for key, channel in items:
                try:
                    before_item = artifact_fingerprint(repo_root, repo_root / "dist" / "pages-pilot")
                except Exception:
                    before_item = {}
                if not fingerprint or before_item.get("sha256") != fingerprint.get("sha256"):
                    artifact_unchanged = False
                    results.append(
                        {
                            "key": key,
                            "itemId": key,
                            "channel": channel,
                            "status": "environment_unavailable",
                            "reason": "artifact_changed_during_run",
                            "passed": False,
                            "checks": {"artifact_unchanged": False},
                        }
                    )
                    continue
                result = run_item(
                    sync_playwright_factory,
                    repo_root,
                    (key, channel),
                    targets,
                    repo_root / "dist" / "pages-pilot",
                )
                try:
                    after_item = artifact_fingerprint(repo_root, repo_root / "dist" / "pages-pilot")
                except Exception:
                    after_item = {}
                if not fingerprint or after_item.get("sha256") != fingerprint.get("sha256"):
                    artifact_unchanged = False
                    result = {
                        "key": key,
                        "itemId": key,
                        "channel": channel,
                        "status": "environment_unavailable",
                        "reason": "artifact_changed_during_run",
                        "passed": False,
                        "checks": {"artifact_unchanged": False},
                    }
                results.append(result)
            try:
                final_artifact = artifact_fingerprint(repo_root, repo_root / "dist" / "pages-pilot")
                if not fingerprint or final_artifact.get("sha256") != fingerprint.get("sha256"):
                    artifact_unchanged = False
            except Exception:
                artifact_unchanged = False
    counts = collections.Counter(str(item.get("status")) for item in results)
    passed = sum(1 for item in results if item.get("passed"))
    scope = _scope(items, fingerprint)
    scope["artifactUnchangedDuringRun"] = bool(artifact_unchanged)
    report = {
        "scope": scope,
        "summary": {
            "total": len(results),
            "passed": passed,
            "failed": len(results) - passed,
            "status_counts": dict(sorted(counts.items())),
            "artifactUnchangedDuringRun": bool(artifact_unchanged),
        },
        "results": results,
    }
    if not formal_report_sanitized(report, (), allowed_hashes):
        fallback_results = [
            {
                "key": key,
                "itemId": key,
                "channel": channel,
                "status": "not_playable",
                "reason": "report_sanitization_failed",
                "passed": False,
                "checks": {},
            }
            for key, channel in items
        ]
        fallback_scope = _scope(items, fingerprint)
        fallback_scope["artifactUnchangedDuringRun"] = bool(artifact_unchanged)
        return {
            "scope": fallback_scope,
            "summary": {
                "total": len(items),
                "passed": 0,
                "failed": len(items),
                "status_counts": {"not_playable": len(items)},
                "artifactUnchangedDuringRun": bool(artifact_unchanged),
            },
            "results": fallback_results,
        }
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.2 formal compiled-pilot live chain")
    parser.add_argument("--list", action="store_true", help="print the five accepted item ids only")
    args = parser.parse_args(argv)
    try:
        items = rc.registered_items()
    except rc.ChainRuntimeError as error:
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
                    "backend": "formal_server.mjs",
                },
                ensure_ascii=True,
                indent=2,
            )
        )
        return 0
    report = run(REPO_ROOT)
    print(json.dumps(report, ensure_ascii=True, indent=2))
    summary = report.get("summary", {})
    return 0 if summary.get("failed") == 0 and summary.get("artifactUnchangedDuringRun") else 1


if __name__ == "__main__":
    raise SystemExit(main())
