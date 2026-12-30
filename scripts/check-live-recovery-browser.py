"""Local-only ordinary live failure/recovery regression; every request is mocked."""
import re
from pathlib import Path
from runpy import run_path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

shared = run_path(str(Path(__file__).with_name("check-vod-browser.py")))
root = shared["root"]
source = {"id": "mock", "name": "模拟源", "versionId": "v1", "channelCount": 4}
channels = [
    {"id": "single", "name": "单线频道", "title": "单线频道", "group": "测试",
     "lineCount": 1, "lineKeys": ["single-0"], "lineKinds": ["hls"]},
    {"id": "multi", "name": "多线频道", "title": "多线频道", "group": "测试",
     "lineCount": 2, "lineKeys": ["multi-0", "multi-1"], "lineKinds": ["hls", "hls"]},
    {"id": "denied", "name": "权限频道", "title": "权限频道", "group": "测试",
     "lineCount": 1, "lineKeys": ["denied-0"], "lineKinds": ["hls"]},
    {"id": "busy", "name": "并发频道", "title": "并发频道", "group": "测试",
     "lineCount": 1, "lineKeys": ["busy-0"], "lineKinds": ["hls"]},
]
line_counts = {ch["id"]: ch["lineCount"] for ch in channels}

playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(60):
    playlist += f"#EXTINF:2.000000,\ndemo{index % 2}.ts\n"
playlist += "#EXT-X-ENDLIST\n"

LEAK_HOST = "mock-secret.invalid"
LEAK_TOKEN = "mock-token-marker-9f3a"
MOCK_ERROR = f"模拟故障：https://{LEAK_HOST}/private.m3u8?token={LEAK_TOKEN} Authorization: Bearer {LEAK_TOKEN}"
SENSITIVE = (LEAK_HOST, LEAK_TOKEN, "Authorization", "Bearer", "private.m3u8", "token=")


def open_live(browser):
    state = {"calls": [], "fail": {}, "external": [], "paths": [], "errors": []}

    def handle(route):
        request = route.request
        url = urlsplit(request.url)
        path = url.path
        state["paths"].append(path)
        if url.hostname != "localhost":
            state["external"].append(request.url)
            return route.abort()
        if path == "/api/live/sources":
            return route.fulfill(json={"sources": [source], "defaultSourceId": source["id"]})
        if path == "/api/live/catalog":
            source_id = (parse_qs(url.query).get("sourceId") or [""])[0]
            if source_id != source["id"]:
                return route.fulfill(status=404, json={"error": {"code": "not_found", "message": "模拟源不存在"}})
            return route.fulfill(json={
                "source": source,
                "groups": [{"name": "测试", "count": len(channels)}],
                "channels": channels,
            })
        if path == "/api/play":
            body = request.post_data_json or {}
            channel_id = str(body.get("channelId") or "")
            line_index = int(body.get("lineIndex") or 0)
            state["calls"].append((channel_id, line_index))
            failure = state["fail"].get((channel_id, line_index))
            if failure:
                status, code, message = failure
                return route.fulfill(status=status, json={"error": {"code": code, "message": message}})
            return route.fulfill(json={
                "url": f"/p/demo.m3u8?mock={channel_id}-{line_index}&seq={len(state['calls'])}",
                "leaseId": f"mock-lease-{len(state['calls'])}",
                "kind": "hls",
                "lineIndex": line_index,
                "lineCount": line_counts.get(channel_id, 1),
                "expiresAt": 4102444800000,
            })
        if path in ("/api/play/stop", "/api/play/started"):
            return route.fulfill(json={})
        if path == "/p/demo.m3u8":
            return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=playlist)
        if path in ("/p/demo0.ts", "/p/demo1.ts"):
            return route.fulfill(status=200, content_type="video/mp2t", path=str(root / "examples" / Path(path).name))
        shared["intercept"](route)

    page = browser.new_page(service_workers="block", viewport={"width": 390, "height": 844})
    page.route("**/*", handle)
    page.on("pageerror", lambda error: state["errors"].append(error.stack or str(error)))
    page.set_default_timeout(12000)
    page.goto("http://localhost/live")
    page.locator('[data-action="play-channel"]').first.wait_for()
    return page, state


def play_channel(page, channel_id):
    page.locator(f'[data-action="play-channel"][data-channel-id="{channel_id}"]').click()


def wait_error(page):
    page.wait_for_function("document.querySelector('#player-status-row')?.dataset.state === 'error'")
    return page.locator("#player-status").inner_text()


def wait_playing(page):
    page.wait_for_function("""() => {
      const video = document.querySelector('#video-player');
      const status = document.querySelector('#player-status');
      const row = document.querySelector('#player-status-row');
      return video && video.videoWidth === 320 && video.readyState >= 2 &&
        video.currentTime > 0.2 && status?.textContent.includes('正在播放') &&
        row?.dataset.state === 'playing';
    }""", timeout=15000)


def assert_no_sensitive(page):
    visible = page.locator("body").inner_text()
    folded = visible.casefold()
    for token in SENSITIVE:
        assert token.casefold() not in folded, (token, visible[-800:])


def assert_loopback_only(state):
    assert not state["external"], state["external"]
    assert not state["errors"], state["errors"]
    assert not any(path.startswith("/api/v2/") or "direct-pilot" in path for path in state["paths"]), state["paths"]
    media = [path for path in state["paths"] if path.startswith("/p/")]
    assert set(media) <= {"/p/demo.m3u8", "/p/demo0.ts", "/p/demo1.ts"}, media


def play_retry_button(page):
    page.wait_for_function("document.querySelector('#player-play')?.textContent.trim() === '播放'")
    button = page.locator("#player-play")
    button.wait_for(state="visible")
    assert button.is_enabled(), "播放 button must remain actionable"
    return button


def check_single_line_retry(browser):
    page, state = open_live(browser)
    try:
        state["fail"][("single", 0)] = (503, "source_unavailable", MOCK_ERROR)
        play_channel(page, "single")
        message = wait_error(page)
        assert "点击“播放”重试" in message, message
        assert_no_sensitive(page)
        button = play_retry_button(page)
        state["fail"].pop(("single", 0))
        before = len(state["calls"])
        button.click()
        wait_playing(page)
        assert len(state["calls"]) > before and all(call == ("single", 0) for call in state["calls"][before:]), state["calls"]
        assert page.locator("#player-status-row").get_attribute("data-state") != "error"
        assert "1/1" in page.locator("#now-playing-line").inner_text()
        assert_no_sensitive(page)
        assert_loopback_only(state)
        print("PASS single line failure -> visible usable 播放 retry -> decoded playback")
    finally:
        page.close()


def check_multi_line_selection(browser):
    page, state = open_live(browser)
    try:
        state["fail"][("multi", 0)] = (503, "source_unavailable", MOCK_ERROR)
        state["fail"][("multi", 1)] = (503, "source_unavailable", MOCK_ERROR)
        play_channel(page, "multi")
        message = wait_error(page)
        assert "直播源与线路" in message, message
        assert_no_sensitive(page)
        route = page.get_by_role("combobox", name="直播源与线路")
        route.wait_for(state="visible")
        assert route.is_enabled(), "直播源与线路 selector must be enabled"
        options = route.locator("option").evaluate_all("els => els.map(e => ({value: e.value, label: e.textContent}))")
        assert {"0:0", "0:1"} <= {item["value"] for item in options}, options
        assert any("1/2" in item["label"] for item in options) and any("2/2" in item["label"] for item in options), options
        state["fail"].clear()
        before = len(state["calls"])
        route.select_option("0:1")
        wait_playing(page)
        assert state["calls"][before:] and all(call == ("multi", 1) for call in state["calls"][before:]), state["calls"]
        assert route.input_value() == "0:1"
        assert "2/2" in page.locator("#now-playing-line").inner_text()
        status = page.locator("#player-status").inner_text()
        assert "正在播放" in status and "已手动切换" in status, status
        assert route.evaluate("el => el.getBoundingClientRect().right <= innerWidth")
        assert_no_sensitive(page)
        assert_loopback_only(state)
        print("PASS multi-line failure -> 直播源与线路 selection -> decoded playback")
    finally:
        page.close()


def check_permission_concurrency_and_channel_clear(browser):
    page, state = open_live(browser)
    try:
        state["fail"][("denied", 0)] = (403, "forbidden", MOCK_ERROR)
        play_channel(page, "denied")
        permission = wait_error(page)
        assert re.search(r"权限|无权|未授权|禁止", permission), permission
        assert_no_sensitive(page)

        state["fail"][("busy", 0)] = (429, "concurrency_limit", MOCK_ERROR)
        play_channel(page, "busy")
        concurrency = wait_error(page)
        assert re.search(r"并发|同时播放|播放数|路", concurrency), concurrency
        assert re.search(r"上限|已满|受限|关闭|稍后|重试", concurrency), concurrency
        assert_no_sensitive(page)

        play_channel(page, "single")
        wait_playing(page)
        status_row = page.locator("#player-status-row")
        status = page.locator("#player-status").inner_text()
        assert status_row.get_attribute("data-state") == "playing"
        assert "正在播放" in status and not re.search(r"权限|并发|同时播放", status), status
        assert page.locator('[data-action="play-channel"][data-channel-id="single"]').get_attribute("aria-current") == "true"
        assert_no_sensitive(page)
        assert_loopback_only(state)
        print("PASS permission/concurrency hints sanitized; channel switch clears error")
    finally:
        page.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        browser = engine.chromium.launch()
        try:
            check_single_line_retry(browser)
            check_multi_line_selection(browser)
            check_permission_concurrency_and_channel_clear(browser)
        finally:
            browser.close()
