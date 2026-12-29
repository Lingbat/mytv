"""Local browser regression for 0.14.3 radio library and queue sync.

All network calls are intercepted. Sync is an in-memory two-account store and
media uses the checked-in demo HLS/TS fixture; nothing reaches a real service.
"""
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
events = []
errors = []
state = {"user": "local", "sync": {"local": {}, "second": {}}, "rev": 0}

stations = [
    {
        "id": "rst_local_1", "type": "radio", "title": "本地 HLS 对照台",
        "sourceId": "test:browser", "sourceItemId": "local-1", "isLive": True,
        "countryCode": "CN", "countryName": "中国大陆", "region": "本地", "city": "北京",
        "languages": ["中文"], "genres": ["音乐"], "frequency": "FM 98.8",
        "artwork": "", "description": "本地可控 HLS 对照样本",
        "capabilities": {"seekable": False, "hasLyrics": False, "hasQualityOptions": False, "hasAlternativeStreams": False},
        "streams": [{"id": "str_local_hls", "codec": "AAC", "bitrateKbps": 128, "protocol": "hls", "hls": True}],
    },
    {
        "id": "rst_local_2", "type": "radio", "title": "本地对照二台",
        "sourceId": "test:browser", "sourceItemId": "local-2", "isLive": True,
        "countryCode": "TW", "countryName": "中国台湾", "region": "本地", "city": "台北",
        "languages": ["中文"], "genres": ["新闻"], "frequency": "FM 99.9",
        "artwork": "", "description": "",
        "capabilities": {"seekable": False, "hasLyrics": False, "hasQualityOptions": False, "hasAlternativeStreams": False},
        "streams": [{"id": "str_local_alt", "codec": "AAC", "bitrateKbps": 64, "protocol": "hls", "hls": True}],
    },
]

fixtures = {
    "/api/auth/setup-status": {"setupRequired": False},
    "/api/privacy": {"pinSet": True, "unlocked": False},
    "/api/live/sources": {"sources": [{"id": "src", "name": "测试直播"}], "defaultSourceId": "src"},
    "/api/live/catalog": {
        "source": {"id": "src", "name": "测试直播", "channelCount": 1},
        "groups": [{"name": "频道", "count": 1}],
        "channels": [{"id": "test-tv", "title": "验证频道", "name": "验证频道", "group": "频道", "lineCount": 1}],
    },
    "/api/radio/catalog": {
        "stations": stations,
        "facets": {"countries": ["中国大陆", "中国台湾"], "languages": ["中文"], "genres": ["音乐", "新闻"]},
        "generatedAt": "2026-12-25T00:00:00.000Z",
    },
    "/api/radio/facets": {
        "countries": [{"code": "CN", "name": "中国大陆"}, {"code": "TW", "name": "中国台湾"}],
        "languages": ["中文"], "genres": ["音乐", "新闻"],
    },
    "/api/epg": {"programmes": []},
    "/api/health": {},
    "/api/hpp": {"plugins": []},
    "/api/vod/sources": {"sources": []},
}

radio_playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(60):
    radio_playlist += "#EXTINF:2.000000,\n"
    radio_playlist += f"/p/demo{index % 2}.ts?n={index}\n"
radio_playlist += "#EXT-X-ENDLIST\n"


def sync_get(uid: str):
    rows = []
    store = state["sync"].setdefault(uid, {})
    for rev, record in sorted(store.items()):
        rows.append({
            "rev": rev, "kind": record["kind"], "id": record["id"],
            "stamp": record["stamp"], "value": record["value"],
        })
    return {"uid": uid, "rows": rows, "more": False, "now": 1, "policy": "fixture", "cursor": state["rev"]}


def sync_post(uid: str, edits):
    store = state["sync"].setdefault(uid, {})
    accepted = []
    for edit in edits or []:
        if not isinstance(edit, dict) or not edit.get("kind") or not edit.get("id"):
            accepted.append(False)
            continue
        key = edit.get("kind") + "/" + edit.get("id")
        state["rev"] += 1
        if edit.get("value") is None:
            for rev, record in list(store.items()):
                if record["kind"] + "/" + record["id"] == key:
                    store.pop(rev, None)
        else:
            store[state["rev"]] = {
                "kind": edit["kind"], "id": edit["id"],
                "stamp": edit.get("stamp", "1000000000000:" + "0" * 32),
                "value": edit["value"],
            }
        accepted.append(True)
    return {"uid": uid, "accepted": accepted}


def sync_values(uid: str, kind: str):
    return [record["value"] for record in state["sync"].get(uid, {}).values() if record["kind"] == kind]


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/auth/setup-status":
        return route.fulfill(json=fixtures[path])
    if path == "/api/me":
        if state["user"] is None:
            return route.fulfill(status=401, json={"error": {"code": "unauthorized", "message": "未登录"}})
        return route.fulfill(json={"user": {"id": state["user"], "username": state["user"], "role": "user"}, "csrfToken": "fixture", "expiresAt": 4102444800000})
    if path == "/api/auth/logout":
        state["user"] = None
        return route.fulfill(json={})
    if path == "/api/auth/login":
        body = request.post_data_json or {}
        state["user"] = "second" if body.get("username") == "second" else "local"
        return route.fulfill(json={"user": {"id": state["user"], "username": state["user"], "role": "user"}, "csrfToken": "fixture", "expiresAt": 4102444800000})
    if path == "/api/sync":
        uid = (parse_qs(url.query).get("uid") or [state["user"] or "local"])[0]
        if request.method == "POST":
            return route.fulfill(json=sync_post(uid, request.post_data_json))
        return route.fulfill(json=sync_get(uid))
    if path == "/api/play":
        body = request.post_data_json or {}
        lease = body.get("leaseId") or f"lease-radio-{len(events) + 1}"
        events.append({"type": "play", "itemId": body.get("itemId"), "streamId": body.get("streamId"), "leaseId": lease})
        return route.fulfill(json={
            "url": f"/p/radio-demo.m3u8?ticket={len(events)}", "leaseId": lease, "kind": "hls",
            "lineIndex": 0, "lineCount": 1, "streamId": body.get("streamId"),
            "expiresAt": 4102444800000, "leaseExpiresAt": 4102444800000,
        })
    if path == "/api/play/renew":
        body = request.post_data_json or {}
        events.append({"type": "renew", "leaseId": body.get("leaseId")})
        return route.fulfill(json={"leaseId": body.get("leaseId"), "leaseExpiresAt": 4102444800000})
    if path == "/api/play/stop":
        body = request.post_data_json or {}
        events.append({"type": "stop", "leaseId": body.get("leaseId")})
        return route.fulfill(json={})
    if path == "/api/play/started":
        body = request.post_data_json or {}
        events.append({"type": "started", "kind": body.get("kind")})
        return route.fulfill(json={})
    if path == "/p/radio-demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=radio_playlist)
    if path in ("/p/demo0.ts", "/p/demo1.ts"):
        return route.fulfill(status=200, content_type="video/mp2t", path=str(root / "examples" / Path(path).name))
    if path in fixtures:
        return route.fulfill(json=fixtures[path])
    if path.startswith("/api/"):
        return route.fulfill(json={})
    if path in ("/radio", "/live", "/vod", "/login", "/admin"):
        return route.fulfill(status=200, content_type="text/html", path=str(root / "index.html"))
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=str(file))
    return route.abort()


def wait_for(predicate, page, timeout=10000):
    elapsed = 0
    while elapsed < timeout:
        if predicate():
            return
        page.wait_for_timeout(100)
        elapsed += 100
    raise AssertionError("timed out waiting for browser state")


def check_browser(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(15000)
    # Exercise the deterministic inline fallback here; Document PiP creation is
    # covered by audio-dock unit tests because headless Chromium does not expose
    # a portable desktop PiP window across platforms.
    page.add_init_script("try { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true }); } catch {}")

    page.goto("http://localhost/radio")
    page.locator(".radio-station-card").first.wait_for()
    page.locator('[data-radio-action="favorite"]').first.wait_for()

    first_favorite = page.locator('[data-radio-action="favorite"][data-radio-id="rst_local_1"]')
    first_favorite.click()
    wait_for(lambda: any(v.get("id") == "rst_local_1" for v in sync_values("local", "radioFav")), page)
    assert first_favorite.get_attribute("aria-pressed") == "true"
    print("PASS favorite writes account-scoped radioFav and updates the card")

    page.locator('.radio-station-card[data-radio-id="rst_local_1"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]') && document.querySelector('audio[data-mytv-audio]').currentTime > 2")
    wait_for(lambda: len(sync_values("local", "radioQueue")) == 2, page)
    wait_for(lambda: any(v.get("id") == "rst_local_1" for v in sync_values("local", "radioRecent")), page)
    queue_values = sync_values("local", "radioQueue")
    assert {v.get("id") for v in queue_values} == {"rst_local_1", "rst_local_2"}
    assert any(v.get("active") is True and v.get("id") == "rst_local_1" for v in queue_values)
    serialized = str(sync_values("local", "radioFav")) + str(sync_values("local", "radioRecent")) + str(queue_values)
    for forbidden in ("/p/", "radio-demo", "secret", "http://", "https://", "headers"):
        assert forbidden not in serialized, serialized
    print("PASS playback records recent/queue sync without URLs, headers or tokens")

    dock_favorite = page.locator('[data-audio-dock="true"] [data-audio-action="favorite"]')
    dock_favorite.wait_for(state="visible")
    assert dock_favorite.get_attribute("aria-pressed") == "true"
    assert dock_favorite.inner_text() == "♥"
    assert "取消收藏电台" in (dock_favorite.get_attribute("aria-label") or "")
    assert page.locator('[data-audio-dock="true"] [data-audio-action="play-mode"]').is_hidden()
    queue_button = page.locator('[data-audio-dock="true"] [data-audio-action="queue"]')
    assert queue_button.is_visible()
    queue_button.click()
    queue_panel = page.locator('.audio-dock-queue-panel')
    assert queue_panel.is_visible()
    assert queue_panel.locator('[data-audio-queue-id]').count() == 2
    assert queue_panel.locator('[data-audio-queue-id="rst_local_1"]').get_attribute("aria-current") == "true"
    assert "本地 HLS 对照台" in queue_panel.inner_text()
    assert "本地对照二台" in queue_panel.inner_text()
    queue_panel.locator('[data-audio-action="queue-close"]').click()
    assert queue_panel.is_hidden()
    expand_button = page.locator('[data-audio-action="expand"]')
    if expand_button.get_attribute("aria-expanded") != "true":
        expand_button.click()
    assert page.locator('[data-audio-dock="true"] [data-audio-action="lyrics"]').is_hidden()
    assert page.locator('[data-audio-dock="true"] [data-audio-action="play-mode"]').is_hidden()
    long_play = page.locator('[data-audio-dock="true"] [data-audio-action="long-play"]')
    assert long_play.is_visible()
    assert page.locator('[data-audio-dock="true"]').get_attribute("data-long-play") == "false"
    assert long_play.get_attribute("aria-pressed") == "false"
    assert "已关闭" in (long_play.get_attribute("aria-label") or "")
    long_play.click()
    page.wait_for_function(
        "document.querySelector('[data-audio-dock=true]').dataset.longPlay === 'true' "
        "&& document.querySelector('[data-audio-dock=true] [data-audio-action=long-play]').getAttribute('aria-pressed') === 'true'"
    )
    assert "已开启" in (long_play.get_attribute("aria-label") or "")
    print("PASS dock radio favorite and queue reflect radio state; music-only controls stay hidden")

    next_button = page.locator('[data-audio-action="next"]')
    next_button.wait_for(state="visible")
    next_button.click()
    page.wait_for_function("document.querySelector('.audio-dock-title') && document.querySelector('.audio-dock-title').textContent === '本地对照二台'")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 1")
    wait_for(lambda: any(v.get("id") == "rst_local_2" for v in sync_values("local", "radioRecent")), page)
    wait_for(lambda: any(v.get("id") == "rst_local_2" and v.get("active") is True for v in sync_values("local", "radioQueue")), page)
    assert page.locator('[data-audio-dock="true"]').get_attribute("data-long-play") == "true"
    assert long_play.get_attribute("aria-pressed") == "true"
    long_play.click()
    page.wait_for_function(
        "document.querySelector('[data-audio-dock=true]').dataset.longPlay === 'false' "
        "&& document.querySelector('[data-audio-dock=true] [data-audio-action=long-play]').getAttribute('aria-pressed') === 'false'"
    )
    print("PASS long-play toggles from details, survives station switching and keeps synced aria state")
    print("PASS expanded dock next control advances the unified queue and updates synced recent/queue")

    expand_button = page.locator('[data-audio-action="expand"]')
    expand_button.click()
    assert expand_button.get_attribute("aria-expanded") == "false"
    previous_button = page.locator('[data-audio-action="previous"]')
    next_button = page.locator('[data-audio-action="next"]')
    assert previous_button.is_visible() and next_button.is_visible()
    previous_button.click()
    page.wait_for_function("document.querySelector('.audio-dock-title')?.textContent === '本地 HLS 对照台'")
    next_button.click()
    page.wait_for_function("document.querySelector('.audio-dock-title')?.textContent === '本地对照二台'")
    print("PASS collapsed dock keeps previous/next controls visible and switches the unified queue")

    page.evaluate("document.activeElement && document.activeElement.blur && document.activeElement.blur()")
    page.keyboard.press("Space")
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'paused'")
    page.keyboard.press("Space")
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'playing' && !document.querySelector('audio[data-mytv-audio]').paused")
    print("PASS Space toggles pause/play without replacing the unified session")

    expand_button.click()
    page.locator('[data-audio-action="mini"]').wait_for(state="visible")
    page.locator('[data-audio-action="mini"]').click()
    mini = page.locator('[data-audio-mini-player="inline"]')
    mini.wait_for(state="visible")
    assert mini.locator('.audio-mini-title').inner_text() == "本地对照二台"
    assert mini.locator('.audio-mini-lyric').is_hidden()
    assert mini.locator('[data-audio-action="play"]').count() == 0
    assert mini.locator('[data-audio-action="pause"]').count() == 0
    mini_toggle = mini.locator('[data-audio-action="toggle-play"]')
    assert mini_toggle.get_attribute("aria-label") == "暂停"
    mini_toggle.click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'paused'")
    assert mini_toggle.get_attribute("aria-label") == "播放"
    mini_toggle.click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'playing'")
    assert mini_toggle.get_attribute("aria-label") == "暂停"
    mini.locator('[data-audio-action="close"]').click()
    mini.wait_for(state="detached")
    assert page.locator('[data-audio-action="mini"]').get_attribute("aria-pressed") == "false"
    print("PASS floating mini player controls the same session and closes cleanly")

    before_route = page.locator("audio[data-mytv-audio]").evaluate("a => a.currentTime")
    page.locator("#nav-live").click()
    page.locator("#video-player").wait_for()
    page.wait_for_timeout(1200)
    assert page.locator("audio[data-mytv-audio]").evaluate("a => a.currentTime") > before_route + 0.5
    page.go_back()
    page.locator(".radio-station-card").first.wait_for()
    recent_grid = page.locator(".radio-recent-grid")
    recent_grid.locator('.radio-station-card[data-radio-id="rst_local_2"]').wait_for()
    assert page.locator('.radio-stations:not(.radio-online) > .radio-grid [data-radio-action="favorite"][data-radio-id="rst_local_1"]').get_attribute("aria-pressed") == "true"
    print("PASS radio playback survives live route/back navigation and restores recent/favorite UI")

    # A second browser context represents another device using the same account.
    second = browser.new_context(service_workers="block")
    page2 = second.new_page()
    page2.route("**/*", intercept)
    page2.on("pageerror", lambda error: errors.append(error.stack))
    page2.set_default_timeout(15000)
    page2.goto("http://localhost/radio")
    page2.locator(".radio-station-card").first.wait_for()
    page2.locator('.radio-stations:not(.radio-online) > .radio-grid [data-radio-action="favorite"][data-radio-id="rst_local_1"]').wait_for()
    assert page2.locator('.radio-stations:not(.radio-online) > .radio-grid [data-radio-action="favorite"][data-radio-id="rst_local_1"]').get_attribute("aria-pressed") == "true"
    page2.locator('.radio-recent-grid .radio-station-card[data-radio-id="rst_local_2"]').wait_for()
    page2.locator('[data-audio-dock="true"]').wait_for(state="visible")
    assert "本地对照二台" in page2.locator('[data-audio-dock="true"]').inner_text()
    print("PASS second browser context restores favorite, recent and queue state from account sync")

    page2.set_viewport_size({"width": 390, "height": 844})
    page2.reload()
    page2.locator(".radio-station-card").first.wait_for()
    dock2 = page2.locator('[data-audio-dock="true"]')
    dock2.locator(".audio-dock-launcher").wait_for(state="visible")
    assert not dock2.locator(".audio-dock-bar").is_visible()
    page2.mouse.move(1, 1)
    pill = dock2.locator(".audio-dock-launcher").bounding_box()
    assert pill is not None
    page2.mouse.move(pill["x"] + pill["width"] / 2, pill["y"] + pill["height"] / 2)
    dock2.locator(".audio-dock-bar").wait_for(state="visible")
    page2.locator('[data-audio-action="next"]').wait_for(state="visible")
    assert page2.locator('[data-audio-action="toggle-play"]').is_visible()
    assert page2.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    print("PASS mobile radio library controls fit without horizontal overflow")

    # Same-device account switch clears the old session/library and does not show old data.
    page.locator("#logout-btn").click()
    page.locator("#login-form").wait_for()
    page.locator("#login-username").fill("second")
    page.locator("#login-password").fill("password-123456")
    page.locator("#login-submit").click()
    page.locator("#nav-radio").wait_for()
    page.locator("#nav-radio").click()
    page.locator(".radio-station-card").first.wait_for()
    page.locator('[data-radio-action="favorite"]').first.wait_for()
    assert page.locator('[data-radio-action="favorite"]').evaluate_all("(nodes) => nodes.every(node => node.getAttribute('aria-pressed') === 'false')")
    assert page.locator(".radio-recent-empty").is_visible()
    assert page.locator('[data-audio-dock="true"]').is_hidden()
    print("PASS account switch disposes the old audio session/library and does not leak favorites or recent items")

    assert not errors, errors
    page2.close()
    second.close()
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
