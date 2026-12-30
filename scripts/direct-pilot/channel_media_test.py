#!/usr/bin/env python3
"""Focused synthetic-media checks for the four pilot channels and static allowlist.

Only localhost HTTPS fixtures are used. The default run uses the Python standard
library; ``--browser`` additionally checks playable live/VOD/WAV playback in
headless Chrome with the isolated Hls.js page. No production routes, real
providers, accounts, or persistent keys are touched.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:  # pragma: no cover - exercised as script and imported module
    from . import media as media_mod
except ImportError:  # pragma: no cover
    import media as media_mod  # type: ignore

EXPECTED_STATIC = {
    "/scripts/direct-pilot/player.js",
    "/scripts/direct-pilot/channels.js",
    "/scripts/direct-pilot/video-channels.js",
    "/scripts/direct-pilot/audio-channels.js",
    "/scripts/direct-pilot/vod-prefetch.js",
    "/scripts/media-lab/playback-v2-lab.js",
    "/node_modules/hls.js/dist/hls.min.js",
    "/public/assets/audio-session.js",
    "/public/assets/music-preferences.js",
    "/public/assets/vod-library.js",
}
EXPECTED_ROUTES = {"live": "media_live", "vod": "media_vod", "music": "media_music", "radio": "media_radio"}
REQUIRED_EXISTING_STATIC = {
    "/public/assets/audio-session.js",
    "/public/assets/music-preferences.js",
    "/scripts/direct-pilot/player.js",
    "/scripts/media-lab/playback-v2-lab.js",
    "/node_modules/hls.js/dist/hls.min.js",
    "/public/assets/vod-library.js",
}


def _check(checks: list[dict[str, Any]], name: str, ok: bool, detail: dict[str, Any] | None = None) -> None:
    entry: dict[str, Any] = {"name": name, "ok": bool(ok)}
    if detail:
        entry.update(detail)
    checks.append(entry)


def _request(
    cluster: media_mod.PilotCluster,
    origin: str,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    return media_mod._https_request(cluster, origin, method, path, headers=headers)


def _segments(playlist: str) -> list[str]:
    return [line.strip() for line in playlist.splitlines() if line.strip() and not line.startswith("#")]


def _media_sequence(playlist: str) -> int | None:
    match = re.search(r"#EXT-X-MEDIA-SEQUENCE:(\d+)", playlist)
    return int(match.group(1)) if match else None


def check_old_compatibility(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> None:
    origin = {"Origin": cluster.site_origin}
    audio_status, audio_headers, audio_body = _request(cluster, cluster.media_origin, "GET", media_mod.AUDIO_PATH, headers=origin)
    audio_range_status, audio_range_headers, audio_range_body = _request(
        cluster, cluster.media_origin, "GET", media_mod.AUDIO_PATH, headers={**origin, "Range": "bytes=0-255"}
    )
    audio_416_status, audio_416_headers, _ = _request(
        cluster, cluster.media_origin, "GET", media_mod.AUDIO_PATH, headers={**origin, "Range": f"bytes={len(audio_body) + 64}-"}
    )
    _check(
        checks,
        "legacy-audio-progressive-compatible",
        audio_status == 200
        and audio_headers.get("content-type") == "audio/wav"
        and audio_body[:4] == b"RIFF"
        and audio_headers.get("access-control-allow-origin") == cluster.site_origin
        and audio_range_status == 206
        and len(audio_range_body) == 256
        and audio_range_headers.get("content-range") == f"bytes 0-255/{len(audio_body)}"
        and audio_416_status == 416
        and audio_416_headers.get("content-range") == f"bytes */{len(audio_body)}",
        {"bytes": len(audio_body), "range_status": audio_range_status, "range_416": audio_416_status},
    )

    master_status, master_headers, master_body = _request(
        cluster, cluster.media_origin, "GET", media_mod.HLS_MASTER_PATH, headers=origin
    )
    master_text = master_body.decode("utf-8", errors="replace")
    variants = _segments(master_text)
    variant_details: list[dict[str, Any]] = []
    variants_ok = master_status == 200 and master_headers.get("access-control-allow-origin") == cluster.site_origin
    for variant_path in variants:
        v_status, v_headers, v_body = _request(cluster, cluster.media_origin, "GET", variant_path, headers=origin)
        v_text = v_body.decode("utf-8", errors="replace")
        segments = _segments(v_text)
        v_ok = (
            v_status == 200
            and v_headers.get("access-control-allow-origin") == cluster.site_origin
            and "#EXT-X-PLAYLIST-TYPE:VOD" in v_text
            and "#EXT-X-ENDLIST" in v_text
            and "#EXT-X-KEY:METHOD=AES-128" in v_text
            and len(segments) == len(cluster._hls_segments.get(variant_path.split("/")[2], []))
        )
        if segments:
            s_status, s_headers, s_body = _request(
                cluster,
                cluster.media_origin,
                "GET",
                f"/hls/{variant_path.split('/')[2]}/{segments[0]}",
                headers={**origin, "Range": "bytes=0-187"},
            )
            v_ok = v_ok and s_status == 206 and len(s_body) == 188 and s_headers.get("access-control-allow-origin") == cluster.site_origin
        variants_ok = variants_ok and v_ok
        variant_details.append({"path": variant_path, "ok": v_ok})
    _check(
        checks,
        "legacy-video-hls-compatible",
        variants_ok and len(variants) == len(media_mod.HLS_VARIANTS),
        {"master_status": master_status, "variants": variant_details},
    )


def check_static_allowlist(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]], gaps: list[str]) -> None:
    allowlist_ok = (
        set(media_mod.STATIC_ALLOWLIST) == EXPECTED_STATIC
        and all(path.startswith("/") and "*" not in path and not path.endswith("/") for path in media_mod.STATIC_ALLOWLIST)
    )
    _check(checks, "static-allowlist-exact-required", allowlist_ok, {"entries": sorted(media_mod.STATIC_ALLOWLIST)})
    dependency_report = media_mod.static_dependency_report(cluster.repo_root)
    _check(
        checks,
        "static-dependencies-allowlisted",
        dependency_report["ok"],
        {"issues": dependency_report["issues"], "entries": dependency_report["entries"]},
    )

    served_ok = True
    served_details: list[dict[str, Any]] = []
    for path in sorted(media_mod.STATIC_ALLOWLIST):
        file_path = cluster.repo_root / path.lstrip("/")
        if not file_path.is_file():
            if path in REQUIRED_EXISTING_STATIC:
                served_ok = False
            gaps.append(f"pending parallel static file: {path}")
            served_details.append({"path": path, "status": "missing", "required_now": path in REQUIRED_EXISTING_STATIC})
            continue
        status, headers, body = _request(cluster, cluster.site_origin, "GET", path)
        head_status, head_headers, head_body = _request(cluster, cluster.site_origin, "HEAD", path)
        ok = (
            status == 200
            and headers.get("content-type") == "text/javascript; charset=utf-8"
            and headers.get("cache-control") == "no-store"
            and headers.get("x-content-type-options") == "nosniff"
            and headers.get("referrer-policy") == "no-referrer"
            and body == file_path.read_bytes()
            and head_status == 200
            and head_body == b""
            and int(head_headers.get("content-length", "0")) == len(body)
        )
        served_ok = served_ok and ok
        served_details.append({"path": path, "status": status, "bytes": len(body), "ok": ok})
    _check(checks, "static-allowlisted-files-served", served_ok, {"files": served_details})

    rejected_paths = (
        "/scripts/direct-pilot/private-helper.js",
        "/scripts/direct-pilot/player.js/extra",
        "/scripts/direct-pilot/%2e%2e/direct-pilot/player.js",
        "/scripts/direct-pilot/",
        "/public/assets/app.js",
        "/public/assets/music-preferences.js/extra",
        "/public/assets/",
    )
    rejected_details: list[dict[str, Any]] = []
    rejected_ok = True
    for path in rejected_paths:
        status, headers, body = _request(cluster, cluster.site_origin, "GET", path)
        ok = status == 404 and body == b'{"error":"not_found"}' and headers.get("cache-control") == "no-store"
        rejected_ok = rejected_ok and ok
        rejected_details.append({"path": path, "status": status, "ok": ok})
    _check(checks, "static-non-allowlisted-rejected", rejected_ok, {"paths": rejected_details})

    proxy_status, _, proxy_body = _request(cluster, cluster.site_origin, "GET", "/p/not-allowed")
    counts_status, _, counts_body = _request(cluster, cluster.site_origin, "GET", "/__pilot_counts")
    _check(
        checks,
        "site-proxy-and-counts-blocked",
        proxy_status == 410
        and proxy_body == b'{"error":"proxy_not_available"}'
        and counts_status == 404
        and counts_body == b'{"error":"not_found"}',
        {"proxy_status": proxy_status, "counts_status": counts_status},
    )


def check_aliases(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> None:
    origin = {"Origin": cluster.site_origin}
    legacy_status, _, legacy_audio = _request(cluster, cluster.media_origin, "GET", media_mod.AUDIO_PATH, headers=origin)
    master_status, _, legacy_master = _request(cluster, cluster.media_origin, "GET", media_mod.HLS_MASTER_PATH, headers=origin)
    if legacy_status != 200 or master_status != 200:
        _check(checks, "alias-legacy-baseline", False, {"audio_status": legacy_status, "master_status": master_status})
        return

    alias_ok = True
    alias_details: list[dict[str, Any]] = []
    for item_id, path, family in media_mod.CHANNEL_MEDIA_ITEMS:
        status, headers, body = _request(cluster, cluster.media_origin, "GET", path, headers=origin)
        head_status, head_headers, head_body = _request(cluster, cluster.media_origin, "HEAD", path, headers=origin)
        range_status, range_headers, range_body = _request(
            cluster, cluster.media_origin, "GET", path, headers={**origin, "Range": "bytes=0-31"}
        )
        miss_status, miss_headers, miss_body = _request(
            cluster, cluster.media_origin, "GET", path, headers={**origin, "Range": f"bytes={len(body) + 64}-"}
        )
        preflight_status, preflight_headers, _ = _request(
            cluster,
            cluster.media_origin,
            "OPTIONS",
            path,
            headers={**origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "Range"},
        )
        no_origin_status, no_origin_headers, _ = _request(cluster, cluster.media_origin, "GET", path)
        wrong_origin_status, wrong_origin_headers, _ = _request(
            cluster, cluster.media_origin, "GET", path, headers={"Origin": cluster.trap_origin}
        )
        is_wav = family in {"music", "radio"}
        expected_type = "audio/wav" if is_wav else "application/vnd.apple.mpegurl"
        reused = body == legacy_audio if is_wav else (body == legacy_master if family == "vod" else body[:4] == b"#EXT")
        item_ok = (
            status == 200
            and headers.get("content-type") == expected_type
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and "access-control-allow-credentials" not in headers
            and headers.get("cache-control") == "no-store"
            and body[:4] == (b"RIFF" if is_wav else b"#EXT")
            and reused
            and head_status == 200
            and head_body == b""
            and int(head_headers.get("content-length", "0")) == len(body)
            and head_headers.get("accept-ranges") == "bytes"
            and range_status == 206
            and len(range_body) == 32
            and range_headers.get("content-range") == f"bytes 0-31/{len(body)}"
            and range_headers.get("access-control-allow-origin") == cluster.site_origin
            and "content-range" in range_headers.get("access-control-expose-headers", "").lower()
            and miss_status == 416
            and miss_body == b""
            and miss_headers.get("content-range") == f"bytes */{len(body)}"
            and miss_headers.get("access-control-allow-origin") == cluster.site_origin
            and preflight_status == 204
            and preflight_headers.get("access-control-allow-origin") == cluster.site_origin
            and "range" in preflight_headers.get("access-control-allow-headers", "").lower()
            and no_origin_status == 403
            and wrong_origin_status == 403
            and "access-control-allow-origin" not in no_origin_headers
            and "access-control-allow-origin" not in wrong_origin_headers
        )
        alias_ok = alias_ok and item_ok
        alias_details.append(
            {
                "item_id": item_id,
                "path": path,
                "family": family,
                "ok": item_ok,
                "status": status,
                "bytes": len(body),
                "range_status": range_status,
                "range_416": miss_status,
                "reused_asset": reused,
            }
        )
    _check(checks, "eight-exact-aliases-cors-range-head", alias_ok, {"aliases": alias_details})

    ledger = cluster.ledger_snapshot("media")
    identity_ok = True
    identity_details: list[dict[str, Any]] = []
    alias_paths = {path for _, path, _ in media_mod.CHANNEL_MEDIA_ITEMS}
    for item_id, path, family in media_mod.CHANNEL_MEDIA_ITEMS:
        matches = [
            event
            for event in ledger
            if event.get("item_id") == item_id
            and event.get("path") == path
            and event.get("route") == EXPECTED_ROUTES[family]
            and int(event.get("status", 0)) == 200
        ]
        identity_ok = identity_ok and bool(matches)
        identity_details.append({"item_id": item_id, "path": path, "events": len(matches)})
    alias_master_paths = {
        event.get("path")
        for event in ledger
        if event.get("route") in set(EXPECTED_ROUTES.values()) and int(event.get("status", 0)) == 200
    }
    _check(
        checks,
        "alias-ledger-keeps-identity-and-path",
        identity_ok and alias_master_paths == alias_paths,
        {"aliases": identity_details, "master_paths": sorted(str(path) for path in alias_master_paths)},
    )

    rejected_media = (
        "/live-3.m3u8",
        "/vod-3.m3u8",
        "/music-3.wav",
        "/radio-3.wav",
        "/hls/low/live-3.m3u8",
        "/hls/high/live-0.m3u8",
        "/hls/low/live-1.m3u8/extra",
        "/live-1.m3u8/extra",
        "/live-1.m3u8%2f..%2fmaster.m3u8",
        "/tone.wav/extra",
        "/master.m3u8/extra",
    )
    rejected_details: list[dict[str, Any]] = []
    rejected_ok = True
    for path in rejected_media:
        status, headers, body = _request(cluster, cluster.media_origin, "GET", path, headers=origin)
        ok = (
            status == 404
            and body == b'{"error":"not_found"}'
            and headers.get("access-control-allow-origin") == cluster.site_origin
        )
        rejected_ok = rejected_ok and ok
        rejected_details.append({"path": path, "status": status, "ok": ok})
    _check(checks, "media-non-allowlisted-rejected", rejected_ok, {"paths": rejected_details})


def check_live_and_vod(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> None:
    origin = {"Origin": cluster.site_origin}
    total_segments = len(cluster._hls_segments.get("low", []))
    window = min(media_mod.LIVE_HLS_WINDOW_SEGMENTS, total_segments)
    live_ok = True
    live_details: list[dict[str, Any]] = []
    first_live_sequence: int | None = None
    for item_id in ("live-1", "live-2"):
        master_path = media_mod.CHANNEL_MEDIA_PATHS[item_id]
        status, headers, body = _request(cluster, cluster.media_origin, "GET", master_path, headers=origin)
        master_text = body.decode("utf-8", errors="replace")
        expected_variants = [f"/hls/{name}/{item_id}.m3u8" for name, *_ in media_mod.HLS_VARIANTS]
        variants = _segments(master_text)
        channel_ok = (
            status == 200
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and "#EXT-X-STREAM-INF" in master_text
            and variants == expected_variants
        )
        variant_details: list[dict[str, Any]] = []
        for variant_path in variants or expected_variants:
            v_status, v_headers, v_body = _request(cluster, cluster.media_origin, "GET", variant_path, headers=origin)
            v_text = v_body.decode("utf-8", errors="replace")
            seq = _media_sequence(v_text)
            segments = _segments(v_text)
            variant_name = variant_path.split("/")[2] if variant_path.count("/") >= 3 else ""
            v_ok = (
                v_status == 200
                and v_headers.get("access-control-allow-origin") == cluster.site_origin
                and "#EXT-X-TARGETDURATION:2" in v_text
                and seq is not None
                and "#EXT-X-ENDLIST" not in v_text
                and "#EXT-X-PLAYLIST-TYPE:VOD" not in v_text
                and len(segments) == window
                and window < total_segments
                and all(re.fullmatch(r"seg_\d+\.ts", seg) for seg in segments)
                and f'#EXT-X-KEY:METHOD=AES-128,URI="{cluster.media_origin + media_mod.HLS_KEY_ROUTE}"' in v_text
            )
            if segments:
                seg_status, seg_headers, seg_body = _request(
                    cluster,
                    cluster.media_origin,
                    "GET",
                    f"/hls/{variant_name}/{segments[0]}",
                    headers={**origin, "Range": "bytes=0-187"},
                )
                key_status, key_headers, key_body = _request(
                    cluster, cluster.media_origin, "GET", media_mod.HLS_KEY_ROUTE, headers=origin
                )
                v_ok = (
                    v_ok
                    and seg_status == 206
                    and len(seg_body) == 188
                    and seg_headers.get("access-control-allow-origin") == cluster.site_origin
                    and key_status == 200
                    and len(key_body) == 16
                    and key_headers.get("access-control-allow-origin") == cluster.site_origin
                )
            if item_id == "live-1" and variant_name == "low" and seq is not None:
                first_live_sequence = seq
            variant_details.append({"path": variant_path, "ok": v_ok, "sequence": seq, "segments": len(segments)})
            channel_ok = channel_ok and v_ok

        before = cluster.live_playlist(item_id, "low", at_seconds=0.0)
        after = cluster.live_playlist(item_id, "low", at_seconds=float(media_mod.HLS_SEGMENT_SECONDS))
        slides_ok = (
            _media_sequence(before) is not None
            and _media_sequence(after) == _media_sequence(before) + 1
            and before != after
            and "#EXT-X-DISCONTINUITY" in after
        )
        channel_ok = channel_ok and slides_ok
        live_ok = live_ok and channel_ok
        live_details.append({"item_id": item_id, "ok": channel_ok, "slides": slides_ok, "variants": variant_details})
    _check(checks, "live-sliding-playlists", live_ok, {"channels": live_details})

    slide_ok = False
    observed: list[int] = []
    if first_live_sequence is not None:
        deadline = time.monotonic() + media_mod.HLS_SEGMENT_SECONDS + 1.5
        while time.monotonic() < deadline:
            _, _, body = _request(cluster, cluster.media_origin, "GET", "/hls/low/live-1.m3u8", headers=origin)
            seq = _media_sequence(body.decode("utf-8", errors="replace"))
            if seq is not None:
                observed.append(seq)
                if seq > first_live_sequence:
                    slide_ok = True
                    break
            time.sleep(0.15)
    _check(
        checks,
        "live-http-sequence-advances",
        slide_ok,
        {"initial": first_live_sequence, "observed": observed[:8], "waited_seconds": media_mod.HLS_SEGMENT_SECONDS + 1.5},
    )

    old_status, _, old_master = _request(cluster, cluster.media_origin, "GET", media_mod.HLS_MASTER_PATH, headers=origin)
    vod_ok = True
    vod_details: list[dict[str, Any]] = []
    for item_id in ("vod-1", "vod-2"):
        path = media_mod.CHANNEL_MEDIA_PATHS[item_id]
        status, headers, body = _request(cluster, cluster.media_origin, "GET", path, headers=origin)
        variants = _segments(body.decode("utf-8", errors="replace"))
        channel_ok = (
            status == 200
            and old_status == 200
            and body == old_master
            and headers.get("access-control-allow-origin") == cluster.site_origin
            and variants == [f"/hls/{name}/index.m3u8" for name, *_ in media_mod.HLS_VARIANTS]
        )
        variant_details: list[dict[str, Any]] = []
        for variant_path in variants:
            v_status, v_headers, v_body = _request(cluster, cluster.media_origin, "GET", variant_path, headers=origin)
            v_text = v_body.decode("utf-8", errors="replace")
            segments = _segments(v_text)
            variant_name = variant_path.split("/")[2] if variant_path.count("/") >= 3 else ""
            v_ok = (
                v_status == 200
                and v_headers.get("access-control-allow-origin") == cluster.site_origin
                and "#EXT-X-PLAYLIST-TYPE:VOD" in v_text
                and "#EXT-X-ENDLIST" in v_text
                and "#EXT-X-KEY:METHOD=AES-128" in v_text
                and len(segments) == len(cluster._hls_segments.get(variant_name, []))
                and len(segments) > 0
            )
            channel_ok = channel_ok and v_ok
            variant_details.append({"path": variant_path, "ok": v_ok, "segments": len(segments)})
        vod_ok = vod_ok and channel_ok
        vod_details.append({"item_id": item_id, "path": path, "ok": channel_ok, "variants": variant_details})
    _check(checks, "vod-complete-hls", vod_ok, {"channels": vod_details})


def check_redirects_and_ledger(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> None:
    origin = {"Origin": cluster.site_origin}
    redirect_ok = True
    details: list[dict[str, Any]] = []
    targets = [path for _, path, _ in media_mod.CHANNEL_MEDIA_ITEMS] + ["/hls/low/live-1.m3u8"]
    try:
        for path in targets:
            target = f"{cluster.trap_origin}/forbidden/redirect{path.replace('/', '-')}"
            cluster.set_redirect(path, target)
            status, headers, body = _request(
                cluster, cluster.media_origin, "GET", path, headers={**origin, "Range": "bytes=0-63"}
            )
            item_id = media_mod.CHANNEL_MEDIA_BY_PATH.get(path)
            expected_item = item_id[0] if item_id else ("live-1" if path == "/hls/low/live-1.m3u8" else None)
            recent = cluster.ledger_snapshot("media")[-1]
            ok = (
                status == 302
                and headers.get("location") == target
                and headers.get("access-control-allow-origin") == cluster.site_origin
                and "access-control-allow-credentials" not in headers
                and headers.get("cache-control") == "no-store"
                and recent.get("route") == "media_redirect"
                and recent.get("path") == path
                and recent.get("item_id") == expected_item
            )
            redirect_ok = redirect_ok and ok
            details.append({"path": path, "status": status, "route": recent.get("route"), "item_id": recent.get("item_id"), "ok": ok})
    finally:
        cluster.clear_redirects()
    _check(checks, "alias-and-live-variant-redirects", redirect_ok, {"redirects": details})

    media_events = cluster.ledger_snapshot("media")
    summary = media_mod.summarize_events(media_events)
    successful = [
        event
        for event in media_events
        if int(event.get("status", 0)) in {200, 204, 206, 302, 416}
        and event.get("route") not in {"media_origin_rejected"}
    ]
    cors_ok = all(event.get("cors_origin_kind") == "site" for event in successful)
    trap_events = cluster.ledger_snapshot("trap")
    _check(
        checks,
        "redirect-trap-zero-hits",
        len(trap_events) == 0,
        {"hits": len(trap_events)},
    )
    _check(
        checks,
        "media-ledger-anonymous-and-cors",
        summary.get("requests_with_cookie", 0) == 0
        and summary.get("requests_with_authorization", 0) == 0
        and summary.get("cors_missing_for_site_origin", 0) == 0
        and cors_ok,
        {
            "requests": summary.get("requests", 0),
            "with_cookie": summary.get("requests_with_cookie", 0),
            "with_authorization": summary.get("requests_with_authorization", 0),
            "cors_missing_for_site_origin": summary.get("cors_missing_for_site_origin", 0),
            "successful_responses": len(successful),
            "routes": summary.get("routes", {}),
        },
    )


def _browser_playability(cluster: media_mod.PilotCluster, checks: list[dict[str, Any]]) -> None:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        _check(checks, "browser-playability", False, {"error": type(error).__name__})
        return

    args = [
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-first-run",
        "--no-proxy-server",
    ]
    with sync_playwright() as playwright:
        browser = None
        launch_errors: list[str] = []
        for attempt in ({"channel": "chrome"}, {}):
            try:
                browser = playwright.chromium.launch(headless=True, args=args, **attempt)
                break
            except Exception as error:  # pragma: no cover - environment dependent
                launch_errors.append(type(error).__name__)
        if browser is None:
            _check(checks, "browser-playability", False, {"launch_errors": launch_errors})
            return
        try:
            context = browser.new_context(ignore_https_errors=True, service_workers="block")
            page = context.new_page()
            page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
            page.wait_for_function("typeof window.Hls === 'function'", timeout=10_000)
            hls_script = r"""
            async ({ path, mediaOrigin, holdMs }) => {
              return await new Promise((resolve) => {
                const video = document.createElement('video');
                video.muted = true; video.playsInline = true; video.preload = 'auto';
                document.body.appendChild(video);
                const hls = new window.Hls();
                let settled = false;
                const finish = (result) => {
                  if (settled) return; settled = true;
                  try { hls.destroy(); } catch {}
                  try { video.remove(); } catch {}
                  resolve(result);
                };
                const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', currentTime: video.currentTime, levels: hls.levels ? hls.levels.length : 0 }), 12000);
                hls.on(window.Hls.Events.ERROR, (_event, data) => {
                  if (data && data.fatal) {
                    clearTimeout(timer);
                    finish({ ok: false, reason: String(data.type) + ':' + String(data.details), currentTime: video.currentTime });
                  }
                });
                hls.on(window.Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => {}); });
                video.addEventListener('timeupdate', () => {
                  if (video.currentTime > 0.15) {
                    setTimeout(() => {
                      clearTimeout(timer);
                      finish({
                        ok: video.currentTime > 0.3,
                        currentTime: Number(video.currentTime.toFixed(3)),
                        levels: hls.levels ? hls.levels.length : 0,
                        duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : null,
                        paused: video.paused,
                        mediaError: video.error ? video.error.code : null,
                      });
                    }, holdMs);
                  }
                });
                hls.loadSource(mediaOrigin + path);
                hls.attachMedia(video);
              });
            }
            """
            audio_script = r"""
            async ({ path, mediaOrigin }) => {
              return await new Promise((resolve) => {
                const audio = document.createElement('audio');
                audio.muted = true; audio.preload = 'auto';
                audio.crossOrigin = 'anonymous';
                document.body.appendChild(audio);
                const timer = setTimeout(() => { audio.remove(); resolve({ ok: false, reason: 'timeout', currentTime: audio.currentTime }); }, 8000);
                audio.addEventListener('error', () => { clearTimeout(timer); const code = audio.error ? audio.error.code : null; audio.remove(); resolve({ ok: false, reason: 'media_error', mediaError: code }); });
                audio.addEventListener('timeupdate', () => {
                  if (audio.currentTime > 0.15) {
                    clearTimeout(timer);
                    const result = {
                      ok: audio.currentTime > 0.2,
                      currentTime: Number(audio.currentTime.toFixed(3)),
                      duration: Number.isFinite(audio.duration) ? Number(audio.duration.toFixed(2)) : null,
                      mediaError: audio.error ? audio.error.code : null,
                    };
                    audio.pause(); audio.remove(); resolve(result);
                  }
                });
                audio.src = mediaOrigin + path;
                audio.play().catch(() => {});
              });
            }
            """
            results: dict[str, Any] = {}
            results["live-1"] = page.evaluate(hls_script, {"path": "/live-1.m3u8", "mediaOrigin": cluster.media_origin, "holdMs": 4200})
            results["vod-1"] = page.evaluate(hls_script, {"path": "/vod-1.m3u8", "mediaOrigin": cluster.media_origin, "holdMs": 700})
            results["music-1"] = page.evaluate(audio_script, {"path": "/music-1.wav", "mediaOrigin": cluster.media_origin})
            results["radio-1"] = page.evaluate(audio_script, {"path": "/radio-1.wav", "mediaOrigin": cluster.media_origin})
            live_ok = bool(results["live-1"].get("ok")) and float(results["live-1"].get("currentTime", 0)) >= 2.4
            vod_ok = bool(results["vod-1"].get("ok")) and (results["vod-1"].get("duration") or 0) >= 19.5
            music_ok = bool(results["music-1"].get("ok"))
            radio_ok = bool(results["radio-1"].get("ok")) and (results["radio-1"].get("duration") or 0) <= 12.2
            _check(
                checks,
                "browser-playability",
                live_ok and vod_ok and music_ok and radio_ok,
                {"results": results},
            )
        finally:
            browser.close()


def run_checks(cluster: media_mod.PilotCluster, *, browser: bool = False) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    gaps: list[str] = []
    cluster.reset_ledgers()
    check_old_compatibility(cluster, checks)
    check_static_allowlist(cluster, checks, gaps)
    check_aliases(cluster, checks)
    check_live_and_vod(cluster, checks)
    check_redirects_and_ledger(cluster, checks)
    if browser:
        _browser_playability(cluster, checks)
    gaps.append("radio-1/radio-2 use a finite 12s synthetic WAV; endless radio streaming/reconnect is not verified")
    return {
        "ok": all(check["ok"] for check in checks),
        "checks": checks,
        "gaps": gaps,
        "route_names": sorted(media_mod.summarize_events(cluster.ledger_snapshot("media")).get("routes", {}).keys()),
        "ledger": media_mod.summarize_events(cluster.ledger_snapshot("media")),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Focused checks for pilot channel media aliases")
    parser.add_argument("--browser", action="store_true", help="also verify playable live/VOD/WAV playback in headless Chrome")
    parser.add_argument("--keep-temp", action="store_true", help="keep the temporary fixture directory for inspection")
    args = parser.parse_args(argv)
    repo_root = Path(__file__).resolve().parents[2]
    cluster = media_mod.PilotCluster(repo_root, keep_temp=args.keep_temp)
    try:
        cluster.prepare().start()
        result = run_checks(cluster, browser=args.browser)
    finally:
        cluster.stop()
    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
