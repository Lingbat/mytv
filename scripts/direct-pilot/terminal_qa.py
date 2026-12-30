#!/usr/bin/env python3
"""MyTV 0.17.2 D3 terminal acceptance on an isolated local HTTPS fixture.

This script reuses the synthetic pilot cluster and control plane from ``demo.py``
and the panel assertions from ``panel_test.py``.  It exercises three distinct
terminal surfaces with an installed local Google Chrome binary (no bundled Chromium fallback):

* narrow-screen touch emulation in a Chromium mobile context (not a real phone);
* desktop keyboard-only traversal and activation;
* a real Chrome application window (``--app``), which reports
  ``display-mode: standalone`` while still being an ephemeral local window,
  not an installed PWA.

The temporary loopback certificate is trusted only through an exact SPKI pin
passed to Chrome.  Global certificate-error bypass flags and
``ignore_https_errors`` are deliberately not used.  No production endpoint,
account configuration, external media, or persistent browser profile is used.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import demo, media as media_mod, panel_test, qa
except ImportError:  # pragma: no cover
    import demo  # type: ignore
    import media as media_mod  # type: ignore
    import panel_test  # type: ignore
    import qa  # type: ignore

CHANNELS = panel_test.CHANNELS
DESKTOP_VIEWPORT = dict(panel_test.VIEWPORT)
MOBILE_VIEWPORT = {"width": 390, "height": 844}
PWA_WINDOW_SIZE = (1100, 760)
BROWSER_BASE_ARGS = [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--no-proxy-server",
]

ACTIVE_JS = r"""
() => {
  const el = document.activeElement;
  if (!el) return null;
  const panel = el.closest('[data-direct-pilot="channels"]');
  const attrs = ['play', 'stop', 'seek', 'next', 'pause', 'resume', 'preview', 'prefetch', 'split', 'close-split'];
  let key = null;
  for (const name of attrs) {
    const value = el.getAttribute('data-pilot-' + name);
    if (value !== null) {
      key = 'data-pilot-' + name + ':' + value;
      break;
    }
  }
  if (!key && el.getAttribute('aria-label')) key = 'aria:' + el.getAttribute('aria-label');
  if (!key) key = el.tagName.toLowerCase() + ':' + String(el.textContent || '').trim();
  return {
    key,
    insidePanel: Boolean(panel),
    focusVisible: Boolean(el.matches(':focus-visible')),
  };
}
"""

DEVICE_JS = r"""
() => ({
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  devicePixelRatio: window.devicePixelRatio,
  maxTouchPoints: Number(navigator.maxTouchPoints || 0),
  coarsePointer: window.matchMedia('(pointer: coarse)').matches,
  noHover: window.matchMedia('(hover: none)').matches,
  standalone: window.matchMedia('(display-mode: standalone)').matches,
})
"""

PWA_MODE_JS = r"""
() => ({
  standalone: window.matchMedia('(display-mode: standalone)').matches,
  minimalUi: window.matchMedia('(display-mode: minimal-ui)').matches,
  browserMode: window.matchMedia('(display-mode: browser)').matches,
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  outerWidth: window.outerWidth,
  outerHeight: window.outerHeight,
  serviceWorkerController: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
})
"""

TOUCH_TARGETS_JS = r"""
() => {
  const panel = document.querySelector('[data-direct-pilot="channels"]');
  if (!panel) return { missing: true, controls: [] };
  const controls = [];
  for (const el of panel.querySelectorAll('button, input')) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) continue;
    const attr = el.getAttribute('data-pilot-play') ? 'play:' + el.getAttribute('data-pilot-play')
      : el.getAttribute('data-pilot-stop') ? 'stop'
      : el.getAttribute('data-pilot-seek') ? 'seek'
      : el.getAttribute('data-pilot-next') ? 'next'
      : el.getAttribute('data-pilot-pause') ? 'pause'
      : el.getAttribute('data-pilot-resume') ? 'resume'
      : el.getAttribute('data-pilot-preview') ? 'preview'
      : el.getAttribute('data-pilot-prefetch') ? 'prefetch'
      : el.getAttribute('data-pilot-split') ? 'split:' + el.getAttribute('data-pilot-split')
      : el.getAttribute('data-pilot-close-split') ? 'close-split'
      : el.getAttribute('aria-label') || el.tagName.toLowerCase();
    controls.push({
      label: attr,
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
    });
  }
  return { missing: false, controls };
}
"""

EXPECTED_TAB_ORDER = [
    "data-pilot-play:video",
    "data-pilot-play:audio",
    "data-pilot-play:live-1",
    "data-pilot-play:live-2",
    "data-pilot-play:vod-1",
    "data-pilot-play:vod-2",
    "data-pilot-play:music-1",
    "data-pilot-play:music-2",
    "data-pilot-play:radio-1",
    "data-pilot-play:radio-2",
    "data-pilot-stop:1",
    "aria:定位秒数",
    "data-pilot-seek:1",
    "data-pilot-next:1",
    "data-pilot-pause:1",
    "data-pilot-resume:1",
    "data-pilot-preview:1",
    "data-pilot-prefetch:1",
    "data-pilot-split:live-1",
    "data-pilot-split:live-2",
    "data-pilot-close-split:1",
    "summary:查看脱敏状态",
]


def _loopback_spki(cert_path: Path) -> str:
    """Return the exact SPKI hash for the generated temporary loopback cert."""
    pubkey = subprocess.run(
        ["openssl", "x509", "-in", str(cert_path), "-pubkey", "-noout"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if pubkey.returncode != 0 or not pubkey.stdout:
        raise RuntimeError("loopback_certificate_pubkey_failed")
    der = subprocess.run(
        ["openssl", "pkey", "-pubin", "-outform", "DER"],
        input=pubkey.stdout,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if der.returncode != 0 or not der.stdout:
        raise RuntimeError("loopback_certificate_der_failed")
    digest = hashlib.sha256(der.stdout).digest()
    return base64.b64encode(digest).decode("ascii")


def _pinned_browser_args(cluster: media_mod.PilotCluster) -> list[str]:
    spki = _loopback_spki(cluster.cert_path)
    return [*BROWSER_BASE_ARGS, f"--ignore-certificate-errors-spki-list={spki}"]


def _select_installed_chrome(executable: str | None, source: str | None) -> tuple[str | None, str]:
    """Accept only an installed Google Chrome executable, never bundled Chromium."""
    if executable and Path(executable).is_file():
        lowered = str(executable).lower()
        if source == "system-chrome" or "google chrome" in lowered or "google-chrome" in lowered:
            return executable, "system-chrome" if source == "system-chrome" else "explicit-chrome"
    return None, "chrome-missing"


def _installed_chrome_executable() -> tuple[str | None, str]:
    executable, source = qa._browser_executable()
    selected, selected_source = _select_installed_chrome(executable, source)
    if selected:
        return selected, selected_source
    for candidate in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/opt/google/chrome/chrome",
    ):
        selected, selected_source = _select_installed_chrome(candidate, "system-chrome")
        if selected:
            return selected, selected_source
    for name in ("google-chrome", "google-chrome-stable"):
        found = shutil.which(name)
        if found:
            return found, "path-chrome"
    return None, "chrome-missing"


def _chrome_launch_attempts() -> list[dict[str, str]]:
    """Return installed-Chrome launch attempts only; no bundled Chromium entry."""
    executable, source = _installed_chrome_executable()
    attempts: list[dict[str, str]] = []
    if executable:
        attempts.append({"executable_path": executable, "source": source})
    attempts.append({"channel": "chrome", "source": "chrome-channel"})
    return attempts


def _launch_headless_browser(
    playwright: Any,
    cluster: media_mod.PilotCluster,
) -> tuple[Any, dict[str, Any]]:
    """Launch installed Google Chrome while pinning only the temporary loopback SPKI.

    ``demo.launch_browser`` uses a global context-level certificate bypass for
    the self-signed fixture and also tries Playwright's bundled Chromium.  D3
    keeps external certificate validation active and refuses bundled Chromium,
    because bundled Chromium must not be counted as Chrome.  If installed
    Chrome is unavailable, this raises ``chrome_unavailable``.
    """
    failures: list[str] = []
    for attempt in _chrome_launch_attempts():
        launch_options: dict[str, Any] = {
            "headless": True,
            "args": _pinned_browser_args(cluster),
        }
        if attempt.get("executable_path"):
            launch_options["executable_path"] = attempt["executable_path"]
        else:
            launch_options["channel"] = "chrome"
        try:
            browser = playwright.chromium.launch(**launch_options)
            return browser, {
                "name": "Chrome",
                "source": attempt["source"],
                "version": browser.version,
                "bundledFallback": False,
            }
        except Exception as error:
            failures.append(f"{attempt['source']}:{type(error).__name__}")
    raise RuntimeError("chrome_unavailable:" + ",".join(failures))


def _pwa_executable() -> tuple[str, str]:
    """Return the installed Google Chrome path for ``--app``; never bundled Chromium."""
    executable, source = _installed_chrome_executable()
    if executable and source != "chrome-missing":
        return executable, source
    raise RuntimeError("chrome_unavailable_for_app_window")


def _open_fixture_page(
    context: Any,
    cluster: media_mod.PilotCluster,
    backend: demo.DemoBackend,
    sanitize: Callable[[str], str],
) -> tuple[Any, qa.BrowserTracker]:
    demo.install_context(context, cluster, backend)
    tracker = qa.BrowserTracker(cluster, sanitize)
    page = context.new_page()
    page.set_default_timeout(15_000)
    tracker.attach(page)
    response = page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
    if response is None or response.status != 200:
        raise RuntimeError("fixture_page_http_error")
    demo.inspect_mount(page, tracker, CHANNELS)
    return page, tracker


def _tap_attr(page: Any, attr: str, value: str | None, expected_text: str | None = None) -> None:
    selector = f'[{attr}="{value}"]' if value is not None else f"[{attr}]"
    locator = page.locator(selector)
    count = locator.count()
    if count != 1:
        raise AssertionError(f"expected one {selector}, found {count}")
    if expected_text is not None:
        actual = locator.inner_text().strip()
        if actual != expected_text:
            raise AssertionError(f"{selector} label {actual!r} != {expected_text!r}")
    locator.scroll_into_view_if_needed(timeout=5_000)
    locator.tap(timeout=10_000)


def _active(page: Any) -> dict[str, Any] | None:
    return page.evaluate(ACTIVE_JS)


def _focus_key(locator: Any) -> None:
    if locator.count() != 1:
        raise AssertionError(f"expected one focus target, found {locator.count()}")
    locator.focus()


def _assert_focused(page: Any, expected_key: str, label: str) -> dict[str, Any]:
    active = _active(page)
    if not active or not active.get("insidePanel") or active.get("key") != expected_key:
        raise AssertionError(f"{label} 焦点丢失: expected={expected_key} actual={active}")
    return active


def _tracker_clean(tracker: qa.BrowserTracker, page: Any, verify: Callable[[str, bool, str], None], label: str) -> dict[str, Any]:
    summary = tracker.summary()
    violations = tracker.csp_violations(page)
    verify(f"{label} 无页面错误", not summary.get("page_errors"), f"pageErrors={len(summary.get('page_errors') or [])}")
    verify(f"{label} 无CSP违例", not violations, f"violations={len(violations)}")
    verify(
        f"{label} 无外部或陷阱请求",
        summary.get("external_requests", 0) == 0 and summary.get("trap_requests", 0) == 0,
        f"external={summary.get('external_requests', 0)} trap={summary.get('trap_requests', 0)}",
    )
    verify(f"{label} 存在匿名合成媒体请求", summary.get("media_requests", 0) > 0, f"mediaRequests={summary.get('media_requests', 0)}")
    return summary


def _wait_split_both(page: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    split_ready = panel_test.wait_state(
        page,
        lambda s: s["split"]["exists"]
        and not s["split"]["hidden"]
        and s["split"]["paused"] is False
        and s["split"]["readyState"] >= 2
        and s["split"]["videoWidth"] > 0
        and s["split"]["videoHeight"] > 0
        and (s["raw"].get("split") or {}).get("itemId") == "live-2"
        and (s["raw"].get("split") or {}).get("status") == "playing"
        and s["statusText"] == "播放中：直播 1",
        "副屏直播 2 就绪",
        timeout=14.0,
    )
    main0 = split_ready["main"]["currentTime"]
    split0 = split_ready["split"]["currentTime"]
    both = panel_test.wait_state(
        page,
        lambda s: not s["split"]["hidden"]
        and s["split"]["paused"] is False
        and s["main"]["currentTime"] >= main0 + 0.15
        and s["split"]["currentTime"] >= split0 + 0.15,
        "主副屏同时推进",
        timeout=7.0,
    )
    return split_ready, both


def _run_mobile(
    playwright: Any,
    cluster: media_mod.PilotCluster,
    backend: demo.DemoBackend,
    sanitize: Callable[[str], str],
    verify: Callable[[str, bool, str], None],
) -> dict[str, Any]:
    browser = context = page = tracker = None
    try:
        browser, browser_meta = _launch_headless_browser(playwright, cluster)
        context = browser.new_context(
            viewport=dict(MOBILE_VIEWPORT),
            screen=dict(MOBILE_VIEWPORT),
            is_mobile=True,
            has_touch=True,
            device_scale_factor=2,
            service_workers="block",
        )
        page, tracker = _open_fixture_page(context, cluster, backend, sanitize)
        initial = panel_test.wait_state(
            page,
            lambda s: s.get("panel", {}).get("exists") and s.get("statusText") == "未播放",
            "移动模拟初始面板",
        )
        device = page.evaluate(DEVICE_JS)
        verify(
            "移动模拟设备上下文",
            device["innerWidth"] == 390
            and device["innerHeight"] == 844
            and device["maxTouchPoints"] > 0
            and device["coarsePointer"] is True
            and device["noHover"] is True,
            f"viewport={device['innerWidth']}x{device['innerHeight']} touchPoints={device['maxTouchPoints']} coarse={device['coarsePointer']} hoverNone={device['noHover']}",
        )
        verify(
            "移动模拟初始不自动播放",
            initial["main"]["paused"] is True
            and initial["main"]["currentSrc"] == ""
            and initial["raw"].get("enabledChannels") == CHANNELS,
            f"paused={initial['main']['paused']} enabled={initial['raw'].get('enabledChannels')}",
        )

        layout_390 = panel_test.check_layout(page, 390, 844, "移动模拟390")
        layout_360 = panel_test.check_layout(page, 360, 740, "移动模拟360")
        layout_320 = panel_test.check_layout(page, 320, 568, "移动模拟320")
        verify(
            "移动模拟390/360/320无横向溢出",
            layout_390["panel"]["right"] <= 391
            and layout_360["panel"]["right"] <= 361
            and layout_320["panel"]["right"] <= 321
            and not layout_390["offenders"]
            and not layout_360["offenders"]
            and not layout_320["offenders"],
            f"390={layout_390['panel']['width']}px 360={layout_360['panel']['width']}px 320={layout_320['panel']['width']}px",
        )
        targets = page.evaluate(TOUCH_TARGETS_JS)
        tiny = [
            item
            for item in targets.get("controls") or []
            if item["width"] < 43.5 or item["height"] < 43.5
        ]
        verify(
            "移动模拟触控目标至少44px",
            not targets.get("missing") and len(targets.get("controls") or []) >= 21 and not tiny,
            f"controls={len(targets.get('controls') or [])} below44={len(tiny)}",
        )

        page.set_viewport_size(dict(MOBILE_VIEWPORT))
        _tap_attr(page, "data-pilot-play", "live-1", "播放 直播 1")
        live = panel_test.wait_playing(page, "live-1", "播放中：直播 1", video=True)
        verify(
            "移动模拟触摸播放直播",
            live["main"]["videoWidth"] > 0 and live["main"]["currentTime"] >= 0.15,
            f"size={live['main']['videoWidth']}x{live['main']['videoHeight']} time={live['main']['currentTime']:.2f}",
        )
        _tap_attr(page, "data-pilot-split", "live-2", "副屏 直播 2")
        _, both = _wait_split_both(page)
        verify(
            "移动模拟触摸开启分屏双画面",
            both["main"]["videoWidth"] > 0 and both["split"]["videoWidth"] > 0,
            f"main={both['main']['videoWidth']}x{both['main']['videoHeight']} split={both['split']['videoWidth']}x{both['split']['videoHeight']}",
        )
        _tap_attr(page, "data-pilot-close-split", None, "关闭副屏")
        panel_test.wait_state(
            page,
            lambda s: s["split"]["hidden"] is True
            and s["raw"].get("split") is None
            and s["statusText"] == "播放中：直播 1",
            "移动模拟关闭副屏",
            timeout=7.0,
        )

        _tap_attr(page, "data-pilot-play", "music-1", "播放 音乐 1")
        music = panel_test.wait_playing(page, "music-1", "播放中：音乐 1", audio_suffix="/music-1.wav")
        verify("移动模拟触摸播放音乐", "/music-1.wav" in music["main"]["currentSrc"], f"time={music['main']['currentTime']:.2f}")
        _tap_attr(page, "data-pilot-pause", "1", "暂停")
        paused = panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "已暂停：音乐 1"
            and s["raw"].get("itemId") == "music-1"
            and s["main"]["paused"] is True,
            "移动模拟暂停音乐",
            timeout=7.0,
        )
        _tap_attr(page, "data-pilot-resume", "1", "继续")
        resumed = panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "播放中：音乐 1"
            and s["raw"].get("itemId") == "music-1"
            and s["main"]["paused"] is False
            and s["main"]["currentTime"] >= paused["main"]["currentTime"] + 0.15,
            "移动模拟继续音乐",
            timeout=8.0,
        )
        verify(
            "移动模拟触摸暂停与继续",
            resumed["main"]["currentTime"] > paused["main"]["currentTime"],
            f"pausedAt={paused['main']['currentTime']:.2f}s resumedAt={resumed['main']['currentTime']:.2f}s",
        )
        _tap_attr(page, "data-pilot-stop", None, "停止")
        panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "已停止：音乐 1"
            and s["raw"].get("active") is False
            and s["main"]["paused"] is True,
            "移动模拟停止音乐",
            timeout=7.0,
        )
        summary = _tracker_clean(tracker, page, verify, "移动模拟")
        return {
            "summary": summary,
            "layouts": {
                "390": layout_390["panel"],
                "360": layout_360["panel"],
                "320": layout_320["panel"],
            },
            "touchTargets": len(targets.get("controls") or []),
            "browser": browser_meta,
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


def _run_keyboard(
    playwright: Any,
    cluster: media_mod.PilotCluster,
    backend: demo.DemoBackend,
    sanitize: Callable[[str], str],
    verify: Callable[[str, bool, str], None],
) -> dict[str, Any]:
    browser = context = page = tracker = None
    try:
        browser, browser_meta = _launch_headless_browser(playwright, cluster)
        context = browser.new_context(viewport=dict(DESKTOP_VIEWPORT), service_workers="block")
        page, tracker = _open_fixture_page(context, cluster, backend, sanitize)
        panel_test.wait_state(
            page,
            lambda s: s.get("panel", {}).get("exists") and s.get("statusText") == "未播放",
            "桌面键盘初始面板",
        )

        _focus_key(page.locator('[data-pilot-play="video"]'))
        sequence = [_active(page)]
        for _ in range(len(EXPECTED_TAB_ORDER) + 4):
            page.keyboard.press("Tab")
            active = _active(page)
            if not active or not active.get("insidePanel"):
                break
            sequence.append(active)
        actual_keys = [item["key"] for item in sequence]
        verify(
            "桌面键盘Tab完整顺序",
            actual_keys == EXPECTED_TAB_ORDER,
            f"focusables={len(actual_keys)} expected={len(EXPECTED_TAB_ORDER)}",
        )
        verify(
            "桌面键盘焦点可见",
            bool(sequence) and all(item.get("focusVisible") is True for item in sequence),
            f"visible={sum(1 for item in sequence if item.get('focusVisible'))}/{len(sequence)}",
        )

        audio_button = page.locator('[data-pilot-play="audio"]')
        _focus_key(audio_button)
        page.keyboard.press("Enter")
        panel_test.wait_playing(page, "audio", "播放中：原音频", audio_suffix="/tone.wav")
        _assert_focused(page, "data-pilot-play:audio", "Enter播放原音频")
        verify("桌面键盘Enter播放并保持焦点", True, "control=play:audio status=播放中：原音频")

        live_button = page.locator('[data-pilot-play="live-1"]')
        _focus_key(live_button)
        page.keyboard.press("Space")
        live = panel_test.wait_playing(page, "live-1", "播放中：直播 1", video=True)
        _assert_focused(page, "data-pilot-play:live-1", "Space播放直播")
        verify(
            "桌面键盘Space播放并保持焦点",
            live["main"]["videoWidth"] > 0,
            f"control=play:live-1 size={live['main']['videoWidth']}x{live['main']['videoHeight']}",
        )

        split_button = page.locator('[data-pilot-split="live-2"]')
        _focus_key(split_button)
        page.keyboard.press("Enter")
        panel_test.wait_state(
            page,
            lambda s: s["split"]["exists"]
            and not s["split"]["hidden"]
            and s["split"]["paused"] is False
            and s["split"]["readyState"] >= 2
            and s["split"]["videoWidth"] > 0
            and (s["raw"].get("split") or {}).get("itemId") == "live-2",
            "桌面键盘开启副屏",
            timeout=14.0,
        )
        _assert_focused(page, "data-pilot-split:live-2", "键盘开启副屏")
        verify("桌面键盘开启副屏后焦点保留", True, "control=split:live-2 split=visible")

        close_button = page.locator('[data-pilot-close-split]')
        _focus_key(close_button)
        page.keyboard.press("Space")
        panel_test.wait_state(
            page,
            lambda s: s["split"]["hidden"] is True
            and s["raw"].get("split") is None
            and s["statusText"] == "播放中：直播 1",
            "桌面键盘关闭副屏",
            timeout=7.0,
        )
        _assert_focused(page, "data-pilot-close-split:1", "键盘关闭副屏")
        verify("桌面键盘关闭副屏后焦点保留", True, "control=close-split split=hidden")

        _focus_key(page.locator('[data-pilot-play="music-1"]'))
        page.keyboard.press("Enter")
        panel_test.wait_playing(page, "music-1", "播放中：音乐 1", audio_suffix="/music-1.wav")

        _focus_key(page.locator('[data-pilot-pause="1"]'))
        page.keyboard.press("Enter")
        paused = panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "已暂停：音乐 1"
            and s["raw"].get("itemId") == "music-1"
            and s["main"]["paused"] is True,
            "桌面键盘暂停音乐",
            timeout=7.0,
        )
        _assert_focused(page, "data-pilot-pause:1", "键盘暂停音乐")

        _focus_key(page.locator('[data-pilot-resume="1"]'))
        page.keyboard.press("Space")
        resumed = panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "播放中：音乐 1"
            and s["raw"].get("itemId") == "music-1"
            and s["main"]["paused"] is False
            and s["main"]["currentTime"] >= paused["main"]["currentTime"] + 0.15,
            "桌面键盘继续音乐",
            timeout=8.0,
        )
        _assert_focused(page, "data-pilot-resume:1", "键盘继续音乐")
        verify(
            "桌面键盘暂停继续并保持焦点",
            resumed["main"]["currentTime"] > paused["main"]["currentTime"],
            f"pausedAt={paused['main']['currentTime']:.2f}s resumedAt={resumed['main']['currentTime']:.2f}s",
        )

        _focus_key(page.locator('[data-pilot-stop="1"]'))
        page.keyboard.press("Enter")
        panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "已停止：音乐 1"
            and s["raw"].get("active") is False
            and s["main"]["paused"] is True,
            "桌面键盘停止音乐",
            timeout=7.0,
        )
        _assert_focused(page, "data-pilot-stop:1", "键盘停止音乐")
        verify("桌面键盘停止后焦点保留", True, "control=stop status=已停止：音乐 1")
        summary = _tracker_clean(tracker, page, verify, "桌面键盘")
        return {"summary": summary, "tabOrder": actual_keys, "browser": browser_meta}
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


def _stop_process_group(process: subprocess.Popen[Any] | None) -> None:
    if process is None or process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            process.terminate()
        except Exception:
            return
    try:
        process.wait(timeout=4)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except Exception:
        try:
            process.kill()
        except Exception:
            pass
    try:
        process.wait(timeout=2)
    except Exception:
        pass


def _run_pwa_app_window(
    playwright: Any,
    cluster: media_mod.PilotCluster,
    backend: demo.DemoBackend,
    sanitize: Callable[[str], str],
    verify: Callable[[str, bool, str], None],
) -> dict[str, Any]:
    executable, chrome_source = _pwa_executable()
    profile_dir = Path(tempfile.mkdtemp(prefix="mytv-terminal-pwa-"))
    process: subprocess.Popen[Any] | None = None
    browser = page = tracker = None
    try:
        args = [
            executable,
            f"--user-data-dir={profile_dir}",
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            *BROWSER_BASE_ARGS,
            f"--ignore-certificate-errors-spki-list={_loopback_spki(cluster.cert_path)}",
            f"--window-size={PWA_WINDOW_SIZE[0]},{PWA_WINDOW_SIZE[1]}",
            f"--app={cluster.site_origin}/",
        ]
        process = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        port_file = profile_dir / "DevToolsActivePort"
        deadline = time.monotonic() + 12.0
        port = 0
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError(f"pwa_app_window_exited:{process.returncode}")
            if port_file.is_file():
                lines = port_file.read_text(encoding="utf-8", errors="ignore").splitlines()
                if lines and lines[0].strip().isdigit():
                    port = int(lines[0].strip())
                    break
            time.sleep(0.1)
        if not port:
            raise RuntimeError("pwa_app_window_debug_port_timeout")

        browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}", timeout=10_000)
        pages = [candidate for context_item in browser.contexts for candidate in context_item.pages]
        matching = [candidate for candidate in pages if candidate.url.startswith(cluster.site_origin)]
        if len(matching) != 1:
            raise RuntimeError(f"pwa_app_window_page_count:{len(matching)}")
        page = matching[0]
        context = page.context
        demo.install_context(context, cluster, backend)
        tracker = qa.BrowserTracker(cluster, sanitize)
        tracker.attach(page)
        response = page.goto(cluster.site_origin + "/", wait_until="domcontentloaded", timeout=15_000)
        if response is None or response.status != 200:
            raise RuntimeError("pwa_fixture_page_http_error")

        connected_version = str(getattr(browser, "version", "") or "")
        if not connected_version:
            user_agent = str(page.evaluate("navigator.userAgent"))
            version_match = re.search(r"Chrome/([0-9.]+)", user_agent)
            connected_version = version_match.group(1) if version_match else "unknown"
        browser_meta = {
            "name": "Chrome",
            "source": chrome_source,
            "version": connected_version,
            "bundledFallback": False,
        }
        mode = page.evaluate(PWA_MODE_JS)
        verify(
            "PWA应用窗口进入standalone显示模式",
            mode["standalone"] is True
            and mode["minimalUi"] is False
            and mode["browserMode"] is False
            and mode["innerWidth"] >= 320
            and mode["outerWidth"] >= mode["innerWidth"],
            f"displayMode=standalone browserMode={mode['browserMode']} viewport={mode['innerWidth']}x{mode['innerHeight']} window={mode['outerWidth']}x{mode['outerHeight']} swController={mode['serviceWorkerController']}",
        )

        demo.inspect_mount(page, tracker, CHANNELS)
        initial = panel_test.wait_state(
            page,
            lambda s: s.get("panel", {}).get("exists") and s.get("statusText") == "未播放",
            "PWA应用窗口初始面板",
        )
        verify(
            "PWA应用窗口初始不自动播放",
            initial["main"]["paused"] is True
            and initial["main"]["currentSrc"] == ""
            and initial["raw"].get("enabledChannels") == CHANNELS,
            f"paused={initial['main']['paused']} enabled={initial['raw'].get('enabledChannels')}",
        )
        layout = page.evaluate(panel_test.OVERFLOW_JS)
        current_width = int(mode["innerWidth"])
        width_ok = (
            not layout.get("missing")
            and (layout.get("panel") or {}).get("scrollWidth", 0) <= (layout.get("panel") or {}).get("clientWidth", 0) + 1
            and (layout.get("panel") or {}).get("right", current_width + 1) <= current_width + 1
            and layout.get("documentScrollWidth", current_width + 1) <= current_width + 1
            and not layout.get("offenders")
        )
        verify(
            "PWA应用窗口面板无横向溢出",
            width_ok,
            f"viewport={current_width}px panel={(layout.get('panel') or {}).get('width')}px offenders={len(layout.get('offenders') or [])}",
        )

        panel_test.click_attr(page, "data-pilot-play", "live-1", "播放 直播 1")
        live = panel_test.wait_playing(page, "live-1", "播放中：直播 1", video=True)
        verify(
            "PWA应用窗口合成视频播放",
            live["main"]["videoWidth"] > 0 and live["main"]["currentTime"] >= 0.15,
            f"size={live['main']['videoWidth']}x{live['main']['videoHeight']} time={live['main']['currentTime']:.2f}",
        )
        panel_test.click_attr(page, "data-pilot-stop", None, "停止")
        panel_test.wait_state(
            page,
            lambda s: s["statusText"] == "已停止：直播 1"
            and s["raw"].get("active") is False
            and s["main"]["paused"] is True,
            "PWA应用窗口停止播放",
            timeout=7.0,
        )
        summary = _tracker_clean(tracker, page, verify, "PWA应用窗口")
        return {"mode": mode, "summary": summary, "layout": layout.get("panel") or {}, "browser": browser_meta}
    finally:
        if page is not None and not page.is_closed():
            try:
                page.evaluate(demo.CLEANUP_JS)
            except Exception:
                pass
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        _stop_process_group(process)
        shutil.rmtree(profile_dir, ignore_errors=True)


def _probe_safari() -> dict[str, Any]:
    app = Path("/Applications/Safari.app")
    driver = shutil.which("safaridriver") or ("/usr/bin/safaridriver" if Path("/usr/bin/safaridriver").is_file() else None)
    version: str | None = None
    driver_error: str | None = None
    if driver:
        try:
            result = subprocess.run([driver, "--version"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=5, check=False)
            if result.returncode == 0:
                version = (result.stdout or "").strip().splitlines()[0] if result.stdout.strip() else ""
            else:
                driver_error = f"exit:{result.returncode}"
        except Exception as error:
            driver_error = type(error).__name__
    return {
        "appInstalled": app.is_dir(),
        "driverPresent": bool(driver),
        "driverVersion": version,
        "driverError": driver_error,
        "automationReady": "unknown",
        "realSafariTested": False,
        "iosSafari": "unknown",
        "note": "未调用会修改系统设置的 safaridriver --enable；未把 Playwright WebKit 当作 Safari/iOS",
    }


def _probe_android() -> dict[str, Any]:
    adb = shutil.which("adb")
    result: dict[str, Any] = {
        "adbPresent": bool(adb),
        "adbVersion": None,
        "devices": "unknown",
        "counts": {},
        "realAndroidChromeTested": False,
        "note": "只读查询 adb；不连接、不安装、不改设备",
    }
    if not adb:
        return result
    try:
        version_run = subprocess.run([adb, "version"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=5, check=False)
        if version_run.returncode == 0 and version_run.stdout.strip():
            result["adbVersion"] = version_run.stdout.strip().splitlines()[0]
    except Exception as error:
        result["adbVersionError"] = type(error).__name__

    try:
        devices_run = subprocess.run([adb, "devices", "-l"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=8, check=False)
        if devices_run.returncode != 0:
            result["devices"] = "unknown"
            result["probeError"] = f"exit:{devices_run.returncode}"
            return result
        counts: dict[str, int] = {}
        for raw_line in devices_run.stdout.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("List of devices") or line.startswith("*"):
                continue
            parts = line.split()
            if len(parts) < 2:
                continue
            state = parts[1]
            counts[state] = counts.get(state, 0) + 1
        result["counts"] = dict(sorted(counts.items()))
        result["devices"] = "connected" if counts.get("device", 0) > 0 else ("no_connected_device" if not counts else "no_authorized_device")
    except subprocess.TimeoutExpired:
        result["devices"] = "unknown"
        result["probeError"] = "timeout"
    except Exception as error:
        result["devices"] = "unknown"
        result["probeError"] = type(error).__name__
    return result


def run_terminal_qa(repo_root: Path) -> dict[str, Any]:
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
        node_before = backend.fetch_counts()
        with sync_playwright() as playwright:
            evidence["mobile"] = _run_mobile(playwright, cluster, backend, sanitize, verify)
            evidence["keyboard"] = _run_keyboard(playwright, cluster, backend, sanitize, verify)
            evidence["pwa"] = _run_pwa_app_window(playwright, cluster, backend, sanitize, verify)

        browser_metas = [
            evidence["mobile"]["browser"],
            evidence["keyboard"]["browser"],
            evidence["pwa"]["browser"],
        ]
        verify(
            "Chrome来源为已安装二进制而非bundled Chromium",
            all(
                meta.get("name") == "Chrome"
                and meta.get("bundledFallback") is False
                and meta.get("source") not in {"", "bundled", "playwright-bundled", "chrome-missing"}
                for meta in browser_metas
            ),
            "headless={}@{} pwa={}@{} bundledFallback=False".format(
                evidence["mobile"]["browser"]["source"],
                evidence["mobile"]["browser"]["version"],
                evidence["pwa"]["browser"]["source"],
                evidence["pwa"]["browser"]["version"],
            ),
        )

        media_summary = media_mod.summarize_events(cluster.ledger_snapshot("media"))
        routes = media_summary.get("routes") or {}
        verify(
            "隔离媒体账本匿名且无越界Origin",
            media_summary.get("requests", 0) > 0
            and media_summary.get("requests_with_cookie", 0) == 0
            and media_summary.get("requests_with_authorization", 0) == 0
            and int(routes.get("media_origin_rejected", 0)) == 0
            and int(routes.get("cors_missing_for_site_origin", 0)) == 0,
            f"requests={media_summary.get('requests', 0)} cookie={media_summary.get('requests_with_cookie', 0)} auth={media_summary.get('requests_with_authorization', 0)} rejected={routes.get('media_origin_rejected', 0)} corsMissing={routes.get('cors_missing_for_site_origin', 0)}",
        )
        node_after = backend.fetch_counts()
        counts = qa._counts_delta(node_before, node_after)
        verify(
            "Node控制面零媒体出站",
            counts.get("status") == "known" and counts.get("delta") == 0 and counts.get("after") == 0,
            f"status={counts.get('status')} after={counts.get('after', 'unknown')} delta={counts.get('delta', 'unknown')}",
        )
        evidence["media"] = {
            "requests": media_summary.get("requests", 0),
            "withCookie": media_summary.get("requests_with_cookie", 0),
            "withAuthorization": media_summary.get("requests_with_authorization", 0),
            "originRejected": routes.get("media_origin_rejected", 0),
            "corsMissing": routes.get("cors_missing_for_site_origin", 0),
        }
        evidence["nodeOutbound"] = counts
        evidence["environment"] = {
            "safari": _probe_safari(),
            "android": _probe_android(),
        }
    except Exception as error:
        print("FAIL: " + sanitize(f"{type(error).__name__}: {error}"), file=sys.stderr)
        raise
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()

    safari = evidence["environment"]["safari"]
    android = evidence["environment"]["android"]
    print(
        "ENV Safari: "
        f"appInstalled={safari['appInstalled']} driverPresent={safari['driverPresent']} "
        f"driverVersion={safari['driverVersion'] or 'unknown'} automationReady={safari['automationReady']} "
        "realSafariTested=unknown iosSafari=unknown"
    )
    print(
        "ENV Android: "
        f"adbPresent={android['adbPresent']} adbVersion={android['adbVersion'] or 'unknown'} "
        f"devices={android['devices']} counts={android['counts']} realAndroidChromeTested=unknown"
    )
    mobile_browser = evidence["mobile"]["browser"]
    keyboard_browser = evidence["keyboard"]["browser"]
    pwa_browser = evidence["pwa"]["browser"]
    print(
        "BROWSER Chrome: "
        f"mobileSource={mobile_browser['source']} mobileVersion={mobile_browser['version']} "
        f"keyboardSource={keyboard_browser['source']} "
        f"pwaSource={pwa_browser['source']} pwaVersion={pwa_browser['version']} bundledFallback=disabled"
    )
    print(
        "terminal PASS "
        f"checks={len(checks)} browser=installed-chrome mobile=ok keyboard=ok pwa=ok realDevices=unknown"
    )
    return {"checks": checks, "evidence": evidence}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.2 D3 terminal acceptance (isolated local fixture)")
    parser.parse_args(argv)
    repo_root = Path(__file__).resolve().parents[2]
    try:
        run_terminal_qa(repo_root)
    except KeyboardInterrupt:
        return 130
    except Exception:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
