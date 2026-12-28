"""Decode synthetic live channels with mocked grants and measure the switch gap."""
import argparse
import json
import os
import subprocess
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--baseline-app", type=Path, help="Run a second comparison with an older app.js")
parser.add_argument("--runs", type=int, default=5)
args = parser.parse_args()
if args.runs < 1:
    parser.error("--runs must be positive")
shared = run_path(str(Path(__file__).resolve().parents[1] / "check-vod-browser.py"))
channels = "abcd"
shared["fixtures"]["/api/live/catalog"]["channels"] = [
    dict(id=key, title=f"测试频道 {key}", name=f"测试频道 {key}", group="测试", lineCount=1)
    for key in channels
]

frame_measurement = """
(target) => {
  const video = document.querySelector('#video-player');
  window.switchMetrics = null;
  let start;
  let lastOldFrame;
  document.addEventListener('click', () => { start = performance.now(); }, {once:true, capture:true});
  let targetLoaded = false;
  const inspect = now => {
    if (video.currentSrc.endsWith('/p/' + target + '.mp4') && targetLoaded) {
      window.switchMetrics = {clickToFrame: now - start, gap: now - (lastOldFrame ?? start)};
      return;
    }
    if (video.currentSrc.endsWith('/p/a.mp4')) lastOldFrame = now;
    video.requestVideoFrameCallback(inspect);
  };
  video.addEventListener('loadeddata', () => {
    targetLoaded = video.currentSrc.endsWith('/p/' + target + '.mp4');
  });
  video.requestVideoFrameCallback(inspect);
}
"""


def run_switch(browser, clip, app=None, rapid=False):
    grants = []
    requests = []
    pending = {}
    errors = []
    lease = "fixture-lease"
    page = browser.new_page(service_workers="block")
    page.set_default_timeout(6000)
    page.on("pageerror", lambda error: errors.append(str(error)))

    def grant(route, key):
        route.fulfill(json=dict(leaseId=lease, kind="progressive", url=f"/p/{key}.mp4", lineIndex=0, lineCount=1))

    def intercept(route):
        path = urlsplit(route.request.url).path
        if path == "/api/play":
            body = route.request.post_data_json
            key = body["channelId"]
            grants.append((key, body.get("leaseId")))
            if key == "b":
                pending[key] = route
                return
            return grant(route, key)
        if path.startswith("/p/") and path.endswith(".mp4"):
            requests.append(path)
            return route.fulfill(content_type="video/mp4", path=clip)
        if path == "/assets/app.js" and app is not None:
            return route.fulfill(content_type="text/javascript", path=app)
        shared["intercept"](route)

    try:
        page.route("**/*", lambda route: intercept(route)
                   if urlsplit(route.request.url).hostname == "localhost" else route.abort())
        page.goto("http://localhost/live")
        video = page.locator("#video-player")
        video.evaluate("video => { video.muted = true }")
        def click(key):
            page.locator(f'[data-action=play-channel][data-channel-id="{key}"]').click()
        click("a")
        page.wait_for_function("document.querySelector('#video-player').currentTime > 0.1")
        target = "d" if rapid else "b"
        page.evaluate(frame_measurement, target)
        with page.expect_request(lambda request: request.url.endswith("/api/play") and request.post_data_json["channelId"] == "b"):
            click("b")
        if rapid:
            page.evaluate("""() => {
              document.querySelector('[data-action=play-channel][data-channel-id="c"]').click();
              document.querySelector('[data-action=play-channel][data-channel-id="d"]').click();
            }""")
        # Simulate a slow grant after the browser dispatched the request.
        page.wait_for_timeout(450)
        if app is None:
            assert video.evaluate("v => !v.paused && v.currentSrc.endsWith('/p/a.mp4') && v.currentTime > .4")
            assert grants == [("a", None), ("b", lease)], grants
        grant(pending.pop("b"), "b")
        page.wait_for_function("window.switchMetrics !== null")
        if rapid and app is None:
            assert grants == [("a", None), ("b", lease), ("d", lease)], grants
            assert all(path not in requests for path in ("/p/b.mp4", "/p/c.mp4")), requests
        assert not errors, errors
        return page.evaluate("window.switchMetrics")
    finally:
        page.close()


def summarize(rows):
    def stats(key):
        values = sorted(row[key] for row in rows)
        position = 0.95 * (len(values) - 1)
        lower = int(position)
        upper = min(lower + 1, len(values) - 1)
        p95 = values[lower] + (values[upper] - values[lower]) * (position - lower)
        middle = len(values) // 2
        p50 = values[middle] if len(values) % 2 else (values[middle - 1] + values[middle]) / 2
        return dict(p50=round(p50, 1), p95=round(p95, 1))
    return dict(samples=len(rows), clickToFrameMs=stats("clickToFrame"), frameGapMs=stats("gap"))


with TemporaryDirectory() as tmp, sync_playwright() as pw:
    clip = Path(tmp) / "clip.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
                    "-t", "6", "-an", "-c:v", "libx264", "-threads", "1", "-profile:v", "baseline",
                    "-movflags", "faststart", str(clip)], check=True)
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    result = {"current": summarize([run_switch(browser, clip) for _ in range(args.runs)])}
    if args.baseline_app:
        result["baseline"] = summarize([run_switch(browser, clip, args.baseline_app.resolve()) for _ in range(args.runs)])
    result["rapidCurrent"] = summarize([run_switch(browser, clip, rapid=True) for _ in range(args.runs)])
    print(json.dumps(result, indent=2))
    browser.close()
