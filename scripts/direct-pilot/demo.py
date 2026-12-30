#!/usr/bin/env python3
"""One-command isolated local HTTPS demo for the 0.17.1 four-channel pilot."""
from __future__ import annotations
import argparse, os, signal, sys
from pathlib import Path
from typing import Any
sys.dont_write_bytecode = True
try:  # pragma: no cover - supports script and module execution
    from . import media as media_mod
    from . import qa
except ImportError:  # pragma: no cover
    import media as media_mod  # type: ignore
    import qa  # type: ignore
CHANNEL_ORDER = ("live", "vod", "music", "radio")
CHANNEL_FILES = ("scripts/direct-pilot/channels.js", "scripts/direct-pilot/video-channels.js", "scripts/direct-pilot/audio-channels.js", "public/assets/audio-session.js", "public/assets/music-preferences.js", "public/assets/vod-library.js")
MOUNT_JS = """async (enabledChannels) => {
  const { mountChannelPilot } = await import('/scripts/direct-pilot/channels.js');
  const Hls = window.Hls;
  window.__channelPilot = mountChannelPilot({ element: document.querySelector('video'), csrf: window.__PILOT__.csrf, mediaOrigin: window.__PILOT__.mediaOrigin, Hls, enabledChannels });
  return window.__channelPilot.snapshot(); }"""
PROBE_JS = """() => {
  const el = document.querySelector('video');
  const pick = (selector, attr) => Array.from(document.querySelectorAll(selector), n => n.getAttribute(attr));
  return { panelCount: document.querySelectorAll('[data-direct-pilot="channels"]').length,
    plays: pick('[data-pilot-play]', 'data-pilot-play'), splits: pick('[data-pilot-split]', 'data-pilot-split'),
    actions: ['stop','seek','preview','next','pause','resume'].map(n => Boolean(document.querySelector('[data-pilot-' + n + ']'))), closeSplit: Boolean(document.querySelector('[data-pilot-close-split]')),
    paused: Boolean(el.paused), currentSrc: String(el.currentSrc || ''), readyState: Number(el.readyState || 0), playingCount: Number(window.__pilot?.playingCount || 0) };
}"""
CLEANUP_JS = """async () => {
  const pilot = window.__channelPilot;
  try {
    if (pilot && typeof pilot.unmount === 'function') await pilot.unmount();
    else if (pilot) {
      try { await pilot.closeSplit(); } catch {}
      try { await pilot.stop(); } catch {}
    }
  } finally {
    document.querySelector('[data-direct-pilot="channels"]')?.remove();
    delete window.__channelPilot;
  }
}"""
# --- CLI normalization -------------------------------------------------------
def parse_channels(raw: list[str] | None) -> list[str]:
    if raw is None:
        return list(CHANNEL_ORDER)
    selected = {name.strip() for value in raw for name in value.split(",") if name.strip()}
    unknown = sorted(selected - set(CHANNEL_ORDER))
    if unknown:
        raise ValueError(f"未知频道 {unknown[0]}，允许 {'/'.join(CHANNEL_ORDER)}")
    if not selected:
        raise ValueError("--channels 至少选择一个频道")
    return [name for name in CHANNEL_ORDER if name in selected]
# --- Node and dependency reuse ----------------------------------------------
class DemoBackend(qa.NodeBackend):
    """qa.NodeBackend with demo-only channel and concurrency environment."""
    def __init__(self, repo_root: Path, media_origin: str, channels: list[str]) -> None:
        super().__init__(repo_root, media_origin)
        self.channels = tuple(channels)
    def start(self, timeout: float = 45.0) -> None:
        keys = ("MYTV_PILOT_CHANNELS", "MYTV_PILOT_MAX_CONCURRENT")
        saved = {key: os.environ.get(key) for key in keys}
        os.environ[keys[0]], os.environ[keys[1]] = ",".join(self.channels), "2"
        try:
            super().start(timeout=timeout)
        finally:
            for key, value in saved.items():
                os.environ.pop(key, None) if value is None else os.environ.__setitem__(key, value)
def missing_files(repo_root: Path) -> list[str]:
    missing = set(qa._missing_dependencies(repo_root))
    missing.update(rel for rel in CHANNEL_FILES if not (repo_root / rel).is_file() or (repo_root / rel).stat().st_size == 0)
    return sorted(missing)
# --- Headful/headless Playwright and mount checks ---------------------------
def launch_browser(playwright: Any, *, headless: bool) -> Any:
    executable, _ = qa._browser_executable()
    args = ["--autoplay-policy=no-user-gesture-required", "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--metrics-recording-only", "--no-first-run", "--no-proxy-server"]
    attempts = ([{"executable_path": executable}] if executable else []) + [{"channel": "chrome"}, {}]
    failures: list[str] = []
    for extra in attempts:
        try:
            return playwright.chromium.launch(headless=headless, args=args, **extra)
        except Exception as error:
            failures.append(f"{extra or 'bundled'}:{type(error).__name__}")
    raise RuntimeError("browser_launch_failed:" + ",".join(failures))
def install_context(context: Any, cluster: media_mod.PilotCluster, backend: qa.NodeBackend) -> None:
    cookie = qa._install_browser_cookie(context, cluster, backend.cookie)
    blocked = not any(cookie.get(k) for k in ("sent_to_media_audio", "sent_to_media_hls", "sent_to_trap"))
    if cookie.get("sent_to_site_api") is not True or not blocked:
        raise RuntimeError("cookie_policy_mismatch")
    qa._install_csp_observer(context, cluster)
def inspect_mount(page: Any, tracker: qa.BrowserTracker, channels: list[str]) -> dict[str, Any]:
    page.wait_for_function("() => window.__pilot && window.__pilot.status !== 'starting'", timeout=15_000)
    if page.evaluate("() => window.__pilot.status") != "ready":
        raise RuntimeError("fixture_page_not_ready")
    snapshot = page.evaluate(MOUNT_JS, channels)
    page.wait_for_selector('[data-direct-pilot="channels"]', state="visible", timeout=5_000)
    page.wait_for_timeout(300)
    probe = page.evaluate(PROBE_JS)
    summary = tracker.summary()
    api_requests = [r for r in tracker.requests if r.get("role") == "site" and r.get("path") in qa.API_PATHS]
    expected_play = ["video", "audio"] + [f"{c}-{i}" for c in channels for i in (1, 2)]
    expected_split = ["live-1", "live-2"] if "live" in channels else []
    checks = {
        "panel_single": probe["panelCount"] == 1,
        "enabled_channels": snapshot.get("enabledChannels") == channels,
        "play_buttons": probe["plays"] == expected_play,
        "split_buttons": probe["splits"] == expected_split,
        "action_controls": all(probe["actions"]) and probe["closeSplit"] == ("live" in channels),
        "no_autoplay": probe["paused"] is True and probe["playingCount"] == 0,
        "no_source": probe["currentSrc"] == "" and probe["readyState"] == 0,
        "no_media_requests": summary.get("media_requests") == 0,
        "no_api_requests": not api_requests,
        "no_external_or_trap": summary.get("external_requests") == 0 and summary.get("trap_requests") == 0,
        "no_page_errors": not summary.get("page_errors"),
        "no_csp_violations": not tracker.csp_violations(page),
    }
    failed = [name for name, ok in checks.items() if not ok]
    if failed:
        raise RuntimeError("smoke_assertions_failed:" + ",".join(failed))
    return {"playButtons": len(probe["plays"]), "splitButtons": len(probe["splits"]),
            "apiRequests": len(api_requests), "mediaRequests": summary.get("media_requests", 0)}
# --- Lifecycle ---------------------------------------------------------------
def run_demo(args: argparse.Namespace, channels: list[str]) -> int:
    repo_root = Path(__file__).resolve().parents[2]
    missing = missing_files(repo_root)
    if missing:
        print("缺少依赖: " + ", ".join(missing), file=sys.stderr)
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        print(f"缺少 Python Playwright: {type(error).__name__}", file=sys.stderr)
        return 2
    cluster = media_mod.PilotCluster(repo_root)
    backend: DemoBackend | None = None
    sanitize = qa._make_sanitizer(cluster, None)
    try:
        cluster.prepare().start()
        backend = DemoBackend(repo_root, cluster.media_origin, channels)
        backend.start(timeout=45.0)
        cluster.configure_node(backend.port, backend.csrf)
        sanitize = qa._make_sanitizer(cluster, backend)
        with sync_playwright() as playwright:
            browser = context = page = tracker = None
            try:
                browser = launch_browser(playwright, headless=args.smoke)
                context = browser.new_context(ignore_https_errors=True, service_workers="block", viewport={"width": 1100, "height": 760})
                install_context(context, cluster, backend)
                tracker = qa.BrowserTracker(cluster, sanitize)
                page = context.new_page()
                page.set_default_timeout(15_000)
                tracker.attach(page)
                response = page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
                if response is None or response.status != 200:
                    raise RuntimeError("fixture_page_http_error")
                result = inspect_mount(page, tracker, channels)
                if args.smoke:
                    page.evaluate(CLEANUP_JS)
                    print("smoke PASS channels={} playButtons={} splitButtons={} apiRequests={} mediaRequests={}".format(
                        ",".join(channels), result["playButtons"], result["splitButtons"], result["apiRequests"], result["mediaRequests"]))
                    return 0
                print("本地隔离试点已就绪 channels={} maxConcurrent=2 playButtons={} splitButtons={}".format(
                    ",".join(channels), result["playButtons"], result["splitButtons"]))
                print("请在浏览器面板操作，关闭浏览器窗口或按 Ctrl+C 结束。")
                stop = [False]
                previous = signal.signal(signal.SIGINT, lambda *_: stop.__setitem__(0, True))
                try:
                    while browser.is_connected() and not page.is_closed() and not stop[0]: page.wait_for_timeout(100)
                except Exception: pass
                finally: signal.signal(signal.SIGINT, previous)
                return 0
            finally:
                if page is not None and not page.is_closed():
                    try:
                        page.evaluate(CLEANUP_JS)
                    except Exception:
                        pass
                for resource in (context, browser):
                    if resource is not None:
                        try:
                            resource.close()
                        except Exception:
                            pass
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        print("FAIL: " + sanitize(f"{type(error).__name__}: {error}"), file=sys.stderr)
        return 1
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 isolated four-channel local demo")
    parser.add_argument("--channels", nargs="+", metavar="CHANNEL",
                        help="显式启用频道，逗号或空格分隔，可选 live/vod/music/radio，默认全部四个")
    parser.add_argument("--smoke", action="store_true", help="无头验收面板挂载、开关和未自动播放")
    args = parser.parse_args(argv)
    try:
        channels = parse_channels(args.channels)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2
    return run_demo(args, channels)
if __name__ == "__main__":
    raise SystemExit(main())
