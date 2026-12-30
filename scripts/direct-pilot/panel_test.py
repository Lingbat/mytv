#!/usr/bin/env python3
"""Headless Chrome UI acceptance for the isolated 0.17.1 pilot control panel.

All playback actions are real Playwright clicks on the panel's data-pilot-*
buttons. JavaScript is only used to mount the panel and read visible DOM/media
state (status text, sanitized output, currentTime, readyState, video size,
bounding boxes). No controller method is invoked through JavaScript.
"""
from __future__ import annotations

import argparse
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import demo, media as media_mod, qa
except ImportError:  # pragma: no cover
    import demo  # type: ignore
    import media as media_mod  # type: ignore
    import qa  # type: ignore

CHANNELS = ["live", "vod", "music", "radio"]
VIEWPORT = {"width": 1100, "height": 760}

UI_STATE_JS = r"""
() => {
  const main = document.getElementById('pilot-media');
  const split = document.querySelector('[data-pilot-split-media]');
  const panel = document.querySelector('[data-direct-pilot="channels"]');
  const statusEl = document.querySelector('[data-pilot-status]');
  const rawEl = document.querySelector('[data-pilot-raw-status]');
  const previewEl = document.querySelector('[data-pilot-preview-result]');
  const prefetchEl = document.querySelector('[data-pilot-prefetch-result]');
  let raw = {};
  try { raw = JSON.parse(rawEl?.textContent || '{}'); } catch {}
  const media = (el) => el ? {
    exists: true,
    hidden: Boolean(el.hidden),
    paused: Boolean(el.paused),
    readyState: Number(el.readyState || 0),
    currentTime: Number.isFinite(Number(el.currentTime)) ? Number(el.currentTime) : 0,
    duration: Number.isFinite(Number(el.duration)) ? Number(el.duration) : null,
    videoWidth: Number(el.videoWidth || 0),
    videoHeight: Number(el.videoHeight || 0),
    currentSrc: String(el.currentSrc || ''),
    error: el.error ? Number(el.error.code) : null,
  } : { exists: false, hidden: true, paused: true, readyState: 0, currentTime: 0,
        duration: null, videoWidth: 0, videoHeight: 0, currentSrc: '', error: null };
  const labels = {};
  for (const el of document.querySelectorAll(
    '[data-pilot-play],[data-pilot-stop],[data-pilot-seek],[data-pilot-next],' +
    '[data-pilot-pause],[data-pilot-resume],[data-pilot-preview],[data-pilot-prefetch],' +
    '[data-pilot-split],[data-pilot-close-split]'
  )) {
    const names = ['play','stop','seek','next','pause','resume','preview','prefetch','split','close-split'];
    const hit = names.map((n) => [n, el.getAttribute('data-pilot-' + n)]).find(([, v]) => v !== null);
    if (hit) labels['data-pilot-' + hit[0] + ':' + (hit[1] || '1')] = String(el.textContent || '').trim();
  }
  return {
    panel: { exists: Boolean(panel) },
    statusText: String(statusEl?.textContent || ''),
    previewText: String(previewEl?.textContent || ''),
    prefetchText: String(prefetchEl?.textContent || ''),
    raw,
    labels,
    main: media(main),
    split: media(split),
  };
}
"""

OVERFLOW_JS = r"""
() => {
  const panel = document.querySelector('[data-direct-pilot="channels"]');
  if (!panel) return { missing: true };
  const vw = window.innerWidth;
  const pr = panel.getBoundingClientRect();
  const offenders = [];
  const inspect = (el, label) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return;
    if (r.left < -1 || r.right > vw + 1 || r.left < pr.left - 1 || r.right > pr.right + 1) {
      offenders.push({ label, left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) });
    }
  };
  inspect(panel, 'panel');
  let index = 0;
  for (const el of panel.querySelectorAll('button, input, output, details, summary, pre, section, strong, video')) {
    index += 1;
    const label = el.getAttribute('data-pilot-play') ? 'play:' + el.getAttribute('data-pilot-play')
      : el.getAttribute('data-pilot-split') ? 'split:' + el.getAttribute('data-pilot-split')
      : el.getAttribute('data-pilot-close-split') ? 'close-split'
      : el.getAttribute('data-pilot-stop') ? 'stop'
      : el.getAttribute('data-pilot-seek') ? 'seek'
      : el.getAttribute('data-pilot-next') ? 'next'
      : el.getAttribute('data-pilot-pause') ? 'pause'
      : el.getAttribute('data-pilot-resume') ? 'resume'
      : el.getAttribute('data-pilot-preview') ? 'preview'
      : el.getAttribute('data-pilot-prefetch') ? 'prefetch'
      : el.getAttribute('data-pilot-preview-result') ? 'preview-result'
      : el.getAttribute('data-pilot-prefetch-result') ? 'prefetch-result'
      : el.tagName.toLowerCase() + ':' + index;
    inspect(el, label);
  }
  return {
    viewportWidth: vw,
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    panel: {
      left: Math.round(pr.left),
      right: Math.round(pr.right),
      width: Math.round(pr.width),
      clientWidth: panel.clientWidth,
      scrollWidth: panel.scrollWidth,
      clientHeight: panel.clientHeight,
      scrollHeight: panel.scrollHeight,
    },
    offenders,
  };
}
"""


def read_state(page: Any) -> dict[str, Any]:
    return page.evaluate(UI_STATE_JS)


def wait_state(page: Any, predicate: Callable[[dict[str, Any]], bool], label: str,
               timeout: float = 12.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        last = read_state(page)
        if predicate(last):
            return last
        page.wait_for_timeout(100)
    compact = {
        "statusText": last.get("statusText"),
        "previewText": last.get("previewText"),
        "prefetchText": last.get("prefetchText"),
        "raw": last.get("raw"),
        "main": {k: last.get("main", {}).get(k) for k in ("paused", "readyState", "currentTime", "videoWidth", "videoHeight")},
        "split": {k: last.get("split", {}).get(k) for k in ("exists", "hidden", "paused", "readyState", "currentTime", "videoWidth")},
    }
    raise AssertionError(f"timeout waiting for {label}: {compact}")


def click_attr(page: Any, attr: str, value: str | None, expected_text: str | None = None) -> None:
    selector = f'[{attr}="{value}"]' if value is not None else f'[{attr}]'
    locator = page.locator(selector)
    count = locator.count()
    if count != 1:
        raise AssertionError(f"expected one {selector}, found {count}")
    if expected_text is not None:
        actual = locator.inner_text().strip()
        if actual != expected_text:
            raise AssertionError(f"{selector} label {actual!r} != {expected_text!r}")
    locator.scroll_into_view_if_needed(timeout=5_000)
    locator.click(timeout=10_000)


def wait_playing(page: Any, item_id: str, label: str, *, video: bool = False,
                 audio_suffix: str | None = None, timeout: float = 14.0) -> dict[str, Any]:
    def ready(s: dict[str, Any]) -> bool:
        raw = s.get("raw") or {}
        main = s.get("main") or {}
        return (
            s.get("statusText") == label
            and raw.get("itemId") == item_id
            and raw.get("active") is True
            and raw.get("status") == "playing"
            and main.get("paused") is False
            and main.get("readyState", 0) >= 2
            and (not video or (main.get("videoWidth", 0) > 0 and main.get("videoHeight", 0) > 0))
            and (audio_suffix is None or audio_suffix in str(main.get("currentSrc", "")))
        )

    state = wait_state(page, ready, f"{label} 就绪", timeout=timeout)
    start = state["main"]["currentTime"]
    advanced = wait_state(
        page,
        lambda s: s.get("statusText") == label
        and s.get("raw", {}).get("itemId") == item_id
        and s.get("main", {}).get("currentTime", 0) >= start + 0.15,
        f"{label} 进度推进",
        timeout=7.0,
    )
    return advanced


def wait_progress_while(page: Any, item_id: str, label: str, min_delta: float = 0.12,
                        timeout: float = 6.0) -> tuple[dict[str, Any], float]:
    before = read_state(page)
    start = before["main"]["currentTime"]
    after = wait_state(
        page,
        lambda s: s.get("statusText") == label
        and s.get("raw", {}).get("itemId") == item_id
        and s.get("raw", {}).get("active") is True
        and s.get("main", {}).get("currentTime", 0) >= start + min_delta,
        f"{label} 继续推进",
        timeout=timeout,
    )
    return after, after["main"]["currentTime"] - start


def check_layout(page: Any, width: int, height: int, label: str) -> dict[str, Any]:
    page.set_viewport_size({"width": width, "height": height})
    page.wait_for_timeout(200)
    layout = page.evaluate(OVERFLOW_JS)
    panel = layout.get("panel") or {}
    width_ok = (
        not layout.get("missing")
        and panel.get("scrollWidth", 0) <= panel.get("clientWidth", 0) + 1
        and panel.get("right", width + 1) <= width + 1
        and panel.get("left", -1) >= -1
        and layout.get("documentScrollWidth", width + 1) <= width + 1
        and not layout.get("offenders")
    )
    if not width_ok:
        raise AssertionError(f"{label} 控制面板溢出: {layout}")
    return layout


def run_panel_test(repo_root: Path) -> dict[str, Any]:
    missing = demo.missing_files(repo_root)
    if missing:
        raise RuntimeError("缺少依赖: " + ", ".join(missing))
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        raise RuntimeError(f"缺少 Python Playwright: {type(error).__name__}") from error

    cluster = media_mod.PilotCluster(repo_root)
    backend: demo.DemoBackend | None = None
    sanitize = qa._make_sanitizer(cluster, None)
    checks: list[dict[str, Any]] = []
    evidence: dict[str, Any] = {}

    def verify(name: str, condition: bool, detail: str) -> None:
        if not condition:
            raise AssertionError(f"{name}: {detail}")
        checks.append({"name": name, "detail": detail})
        print(f"PASS {name}: {detail}")

    try:
        cluster.prepare().start()
        backend = demo.DemoBackend(repo_root, cluster.media_origin, CHANNELS)
        backend.start(timeout=45.0)
        cluster.configure_node(backend.port, backend.csrf)
        sanitize = qa._make_sanitizer(cluster, backend)
        with sync_playwright() as playwright:
            browser = context = page = tracker = None
            try:
                browser = demo.launch_browser(playwright, headless=True)
                context = browser.new_context(ignore_https_errors=True, service_workers="block", viewport=VIEWPORT)
                demo.install_context(context, cluster, backend)
                tracker = qa.BrowserTracker(cluster, sanitize)
                page = context.new_page()
                page.set_default_timeout(15_000)
                tracker.attach(page)
                response = page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
                if response is None or response.status != 200:
                    raise RuntimeError("fixture_page_http_error")
                demo.inspect_mount(page, tracker, CHANNELS)

                initial = wait_state(page, lambda s: s.get("panel", {}).get("exists") and s.get("statusText") == "未播放", "初始面板")
                expected_labels = {
                    "data-pilot-play:video": "播放 原视频",
                    "data-pilot-play:audio": "播放 原音频",
                    "data-pilot-play:live-1": "播放 直播 1",
                    "data-pilot-play:live-2": "播放 直播 2",
                    "data-pilot-play:vod-1": "播放 点播 1",
                    "data-pilot-play:vod-2": "播放 点播 2",
                    "data-pilot-play:music-1": "播放 音乐 1",
                    "data-pilot-play:music-2": "播放 音乐 2",
                    "data-pilot-play:radio-1": "播放 电台 1",
                    "data-pilot-play:radio-2": "播放 电台 2",
                    "data-pilot-stop:1": "停止",
                    "data-pilot-seek:1": "定位",
                    "data-pilot-next:1": "下一项",
                    "data-pilot-pause:1": "暂停",
                    "data-pilot-resume:1": "继续",
                    "data-pilot-preview:1": "查看下一项",
                    "data-pilot-prefetch:1": "预取下一项",
                    "data-pilot-split:live-1": "副屏 直播 1",
                    "data-pilot-split:live-2": "副屏 直播 2",
                    "data-pilot-close-split:1": "关闭副屏",
                }
                actual_labels = initial.get("labels") or {}
                mismatches = {k: actual_labels.get(k) for k, v in expected_labels.items() if actual_labels.get(k) != v}
                verify("面板中文控制与data属性", not mismatches and len(actual_labels) == len(expected_labels),
                       f"buttons={len(actual_labels)} mismatches={mismatches}")
                verify("初始不自动播放", initial["main"]["paused"] is True and initial["main"]["currentSrc"] == "" and initial["raw"].get("enabledChannels") == CHANNELS,
                       f"paused={initial['main']['paused']} enabled={initial['raw'].get('enabledChannels')}")

                # Legacy audio/video stay available without new channel switches.
                click_attr(page, "data-pilot-play", "video", "播放 原视频")
                legacy_video = wait_playing(page, "video", "播放中：原视频", video=True)
                verify("原视频保留", legacy_video["main"]["videoWidth"] > 0,
                       f"size={legacy_video['main']['videoWidth']}x{legacy_video['main']['videoHeight']} time={legacy_video['main']['currentTime']:.2f}")
                click_attr(page, "data-pilot-play", "audio", "播放 原音频")
                legacy_audio = wait_playing(page, "audio", "播放中：原音频", audio_suffix="/tone.wav")
                verify("原音频保留", "/tone.wav" in legacy_audio["main"]["currentSrc"],
                       f"time={legacy_audio['main']['currentTime']:.2f} readyState={legacy_audio['main']['readyState']}")

                # Live + split screen + close split.
                click_attr(page, "data-pilot-play", "live-1", "播放 直播 1")
                live = wait_playing(page, "live-1", "播放中：直播 1", video=True)
                verify("直播播放画面与进度", live["main"]["videoWidth"] > 0,
                       f"size={live['main']['videoWidth']}x{live['main']['videoHeight']} time={live['main']['currentTime']:.2f}")

                click_attr(page, "data-pilot-split", "live-2", "副屏 直播 2")
                split_ready = wait_state(
                    page,
                    lambda s: s["split"]["exists"] and not s["split"]["hidden"]
                    and s["split"]["paused"] is False and s["split"]["readyState"] >= 2
                    and s["split"]["videoWidth"] > 0 and s["split"]["videoHeight"] > 0
                    and (s["raw"].get("split") or {}).get("itemId") == "live-2"
                    and (s["raw"].get("split") or {}).get("status") == "playing"
                    and s["statusText"] == "播放中：直播 1",
                    "副屏直播 2 就绪",
                    timeout=14.0,
                )
                main0 = split_ready["main"]["currentTime"]
                split0 = split_ready["split"]["currentTime"]
                both = wait_state(
                    page,
                    lambda s: not s["split"]["hidden"] and s["split"]["paused"] is False
                    and s["main"]["currentTime"] >= main0 + 0.15
                    and s["split"]["currentTime"] >= split0 + 0.15,
                    "主副屏同时推进",
                    timeout=7.0,
                )
                verify("直播分屏双画面推进", both["main"]["videoWidth"] > 0 and both["split"]["videoWidth"] > 0,
                       f"main +{both['main']['currentTime'] - main0:.2f}s split +{both['split']['currentTime'] - split0:.2f}s")

                click_attr(page, "data-pilot-close-split", None, "关闭副屏")
                closed = wait_state(
                    page,
                    lambda s: s["split"]["hidden"] is True and s["split"]["paused"] is True
                    and s["raw"].get("split") is None
                    and s["statusText"] == "播放中：直播 1" and s["main"]["paused"] is False,
                    "关闭副屏",
                    timeout=7.0,
                )
                main_after_close = closed["main"]["currentTime"]
                continued = wait_state(
                    page,
                    lambda s: s["statusText"] == "播放中：直播 1"
                    and s["main"]["currentTime"] >= main_after_close + 0.15,
                    "关闭副屏后主屏继续",
                    timeout=6.0,
                )
                verify("关闭副屏", closed["split"]["hidden"] and closed["split"]["paused"],
                       f"hidden=True paused=True main +{continued['main']['currentTime'] - main_after_close:.2f}s")

                click_attr(page, "data-pilot-play", "live-2", "播放 直播 2")
                live2 = wait_playing(page, "live-2", "播放中：直播 2", video=True)
                verify("直播2主播放", live2["main"]["videoWidth"] > 0,
                       f"time={live2['main']['currentTime']:.2f} size={live2['main']['videoWidth']}x{live2['main']['videoHeight']}")

                # VOD preview + explicit prefetch.
                click_attr(page, "data-pilot-play", "vod-1", "播放 点播 1")
                vod = wait_playing(page, "vod-1", "播放中：点播 1", video=True)
                verify("点播播放画面与进度", vod["main"]["videoWidth"] > 0,
                       f"size={vod['main']['videoWidth']}x{vod['main']['videoHeight']} time={vod['main']['currentTime']:.2f}")

                click_attr(page, "data-pilot-preview", "1", "查看下一项")
                previewed = wait_state(
                    page,
                    lambda s: s["previewText"] == "下一项：点播 2"
                    and s["statusText"] == "播放中：点播 1"
                    and s["raw"].get("itemId") == "vod-1"
                    and s["main"]["currentTime"] >= vod["main"]["currentTime"] + 0.10,
                    "点播预览下一项",
                    timeout=7.0,
                )
                verify("点播预览下一项", previewed["previewText"] == "下一项：点播 2",
                       f"result={previewed['previewText']} main={previewed['main']['currentTime']:.2f}")

                click_attr(page, "data-pilot-prefetch", "1", "预取下一项")
                prefetched = wait_state(
                    page,
                    lambda s: bool(re.fullmatch(r"预取完成（\d+ 字节）", s["prefetchText"]))
                    and s["statusText"] == "播放中：点播 1"
                    and s["raw"].get("itemId") == "vod-1" and s["raw"].get("active") is True,
                    "点播预取下一项",
                    timeout=15.0,
                )
                match = re.fullmatch(r"预取完成（(\d+) 字节）", prefetched["prefetchText"])
                prefetch_bytes = int(match.group(1)) if match else 0
                verify("点播预取下一项", prefetch_bytes > 0,
                       f"result={prefetched['prefetchText']}")
                after_prefetch, delta = wait_progress_while(page, "vod-1", "播放中：点播 1")
                verify("预取不抢占当前点播", after_prefetch["raw"].get("itemId") == "vod-1" and delta >= 0.10,
                       f"main +{delta:.2f}s item={after_prefetch['raw'].get('itemId')}")

                click_attr(page, "data-pilot-play", "vod-2", "播放 点播 2")
                vod2 = wait_playing(page, "vod-2", "播放中：点播 2", video=True)
                verify("点播2播放画面与进度", vod2["main"]["videoWidth"] > 0,
                       f"time={vod2['main']['currentTime']:.2f} size={vod2['main']['videoWidth']}x{vod2['main']['videoHeight']}")

                # Music pause + resume.
                click_attr(page, "data-pilot-play", "music-1", "播放 音乐 1")
                music = wait_playing(page, "music-1", "播放中：音乐 1", audio_suffix="/music-1.wav")
                verify("音乐播放进度", "/music-1.wav" in music["main"]["currentSrc"],
                       f"time={music['main']['currentTime']:.2f} readyState={music['main']['readyState']}")

                click_attr(page, "data-pilot-pause", "1", "暂停")
                paused = wait_state(
                    page,
                    lambda s: s["statusText"] == "已暂停：音乐 1" and s["raw"].get("status") == "paused"
                    and s["raw"].get("itemId") == "music-1" and s["main"]["paused"] is True,
                    "音乐暂停",
                    timeout=7.0,
                )
                page.wait_for_timeout(450)
                held = read_state(page)
                verify("音乐暂停保持", held["statusText"] == "已暂停：音乐 1" and held["main"]["paused"] is True
                       and abs(held["main"]["currentTime"] - paused["main"]["currentTime"]) <= 0.12,
                       f"time={held['main']['currentTime']:.2f} paused={held['main']['paused']}")

                click_attr(page, "data-pilot-resume", "1", "继续")
                resumed = wait_state(
                    page,
                    lambda s: s["statusText"] == "播放中：音乐 1" and s["raw"].get("status") == "playing"
                    and s["raw"].get("itemId") == "music-1" and s["main"]["paused"] is False
                    and s["main"]["currentTime"] >= held["main"]["currentTime"] + 0.15,
                    "音乐继续",
                    timeout=8.0,
                )
                verify("音乐继续播放", resumed["main"]["currentTime"] > held["main"]["currentTime"],
                       f"time={resumed['main']['currentTime']:.2f} delta=+{resumed['main']['currentTime'] - held['main']['currentTime']:.2f}s")

                click_attr(page, "data-pilot-play", "music-2", "播放 音乐 2")
                music2 = wait_playing(page, "music-2", "播放中：音乐 2", audio_suffix="/music-2.wav")
                verify("音乐2播放", "/music-2.wav" in music2["main"]["currentSrc"],
                       f"time={music2['main']['currentTime']:.2f} readyState={music2['main']['readyState']}")

                # Radio channels + stop.
                click_attr(page, "data-pilot-play", "radio-1", "播放 电台 1")
                radio1 = wait_playing(page, "radio-1", "播放中：电台 1", audio_suffix="/radio-1.wav")
                verify("电台1播放", "/radio-1.wav" in radio1["main"]["currentSrc"],
                       f"time={radio1['main']['currentTime']:.2f} readyState={radio1['main']['readyState']}")

                click_attr(page, "data-pilot-play", "radio-2", "播放 电台 2")
                radio2 = wait_playing(page, "radio-2", "播放中：电台 2", audio_suffix="/radio-2.wav")
                verify("电台2切换播放", "/radio-2.wav" in radio2["main"]["currentSrc"],
                       f"time={radio2['main']['currentTime']:.2f}")

                click_attr(page, "data-pilot-stop", None, "停止")
                stopped = wait_state(
                    page,
                    lambda s: s["statusText"] == "已停止：电台 2" and s["raw"].get("active") is False
                    and s["raw"].get("itemId") == "radio-2" and s["raw"].get("split") is None
                    and s["main"]["paused"] is True,
                    "停止电台",
                    timeout=7.0,
                )
                stop_time = stopped["main"]["currentTime"]
                page.wait_for_timeout(500)
                quiescent = read_state(page)
                verify("停止后保持静止", quiescent["statusText"] == "已停止：电台 2"
                       and quiescent["main"]["paused"] is True
                       and abs(quiescent["main"]["currentTime"] - stop_time) <= 0.12,
                       f"time={quiescent['main']['currentTime']:.2f} paused={quiescent['main']['paused']}")

                # Verify observed synthetic media paths and anonymous media access.
                media_events = cluster.ledger_snapshot("media")
                media_paths = {str(event.get("path")) for event in media_events}
                required_paths = {
                    "/master.m3u8", "/tone.wav",
                    "/live-1.m3u8", "/live-2.m3u8", "/vod-1.m3u8", "/vod-2.m3u8",
                    "/music-1.wav", "/music-2.wav", "/radio-1.wav", "/radio-2.wav",
                }
                missing_paths = sorted(required_paths - media_paths)
                media_summary = media_mod.summarize_events(media_events)
                verify("媒体路径与匿名访问", not missing_paths
                       and media_summary.get("requests_with_cookie", 0) == 0
                       and media_summary.get("requests_with_authorization", 0) == 0,
                       f"paths={sorted(media_paths & required_paths)} missing={missing_paths} cookie={media_summary.get('requests_with_cookie', 0)} auth={media_summary.get('requests_with_authorization', 0)}")

                # Narrow viewport: open raw details, verify controls, then open split and verify media.
                page.locator("[data-pilot-raw] summary").click()
                page.wait_for_function("() => Boolean(document.querySelector('[data-pilot-raw][open]'))", timeout=5_000)
                layout = check_layout(page, 360, 740, "窄屏关闭副屏")
                verify("窄屏360面板无溢出", True,
                       f"panel={layout['panel']['width']}px scroll={layout['panel']['scrollWidth']}/{layout['panel']['clientWidth']} doc={layout['documentScrollWidth']}/{layout['viewportWidth']}")
                click_attr(page, "data-pilot-play", "live-1", "播放 直播 1")
                narrow_live = wait_playing(page, "live-1", "播放中：直播 1", video=True)
                click_attr(page, "data-pilot-split", "live-2", "副屏 直播 2")
                wait_state(
                    page,
                    lambda s: s["split"]["exists"] and not s["split"]["hidden"]
                    and s["split"]["videoWidth"] > 0
                    and (s["raw"].get("split") or {}).get("itemId") == "live-2",
                    "窄屏副屏可见",
                    timeout=14.0,
                )
                layout_split = check_layout(page, 360, 740, "窄屏副屏可见")
                verify("窄屏360分屏可见无溢出", layout_split["panel"]["right"] <= 361 and not layout_split["offenders"],
                       f"panelRight={layout_split['panel']['right']} offenders={len(layout_split['offenders'])}")
                layout_320 = check_layout(page, 320, 568, "窄屏320分屏可见")
                verify("窄屏320分屏可见无溢出", layout_320["panel"]["right"] <= 321 and not layout_320["offenders"],
                       f"panel={layout_320['panel']['width']}px scroll={layout_320['panel']['scrollWidth']}/{layout_320['panel']['clientWidth']}")

                click_attr(page, "data-pilot-close-split", None, "关闭副屏")
                wait_state(page, lambda s: s["split"]["hidden"] is True and s["raw"].get("split") is None, "窄屏关闭副屏", timeout=7.0)
                click_attr(page, "data-pilot-stop", None, "停止")
                wait_state(page, lambda s: s["raw"].get("active") is False and s["main"]["paused"] is True, "窄屏停止", timeout=7.0)

                summary = tracker.summary()
                verify("无页面错误", not summary.get("page_errors"), f"pageErrors={len(summary.get('page_errors') or [])}")
                verify("无CSP违例", not tracker.csp_violations(page), f"violations={len(tracker.csp_violations(page))}")
                verify("无外部或陷阱请求", summary.get("external_requests", 0) == 0 and summary.get("trap_requests", 0) == 0,
                       f"external={summary.get('external_requests', 0)} trap={summary.get('trap_requests', 0)}")
                evidence = {
                    "checks": len(checks),
                    "mediaRequests": summary.get("media_requests", 0),
                    "narrow": {"360": layout_split["panel"], "320": layout_320["panel"]},
                }
            finally:
                if page is not None and not page.is_closed():
                    try:
                        page.evaluate(demo.CLEANUP_JS)
                    except Exception:
                        pass
                for resource in (context, browser):
                    if resource is not None:
                        try:
                            resource.close()
                        except Exception:
                            pass
    except Exception as error:
        print("FAIL: " + sanitize(f"{type(error).__name__}: {error}"), file=sys.stderr)
        raise
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()

    print(f"panel PASS checks={len(checks)} mediaRequests={evidence.get('mediaRequests', 0)}")
    return {"checks": checks, "evidence": evidence}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 headless Chrome panel UI acceptance")
    parser.parse_args(argv)
    repo_root = Path(__file__).resolve().parents[2]
    try:
        run_panel_test(repo_root)
    except KeyboardInterrupt:
        return 130
    except Exception:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
