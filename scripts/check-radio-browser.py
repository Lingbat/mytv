"""Repeatable local radio playback browser check (Playwright + Chromium).

All network traffic is intercepted. The audio stream is a generated HLS playlist
built from the checked-in demo TS segments, so the test does not depend on a
public station and never writes a real upstream URL or playback token to disk.
"""
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
events = []
errors = []
grants = []

stations = [
    {
        "id": "rst_local_1",
        "type": "radio",
        "title": "本地 HLS 对照台",
        "sourceId": "test:browser",
        "sourceItemId": "local-1",
        "isLive": True,
        "countryCode": "CN",
        "countryName": "中国",
        "region": "河北",
        "city": "",
        "languages": ["中文"],
        "genres": ["音乐"],
        "frequency": "",
        "homepage": "",
        "artwork": "",
        "description": "本地可控 HLS 对照样本",
        "capabilities": {
            "seekable": False,
            "hasLyrics": False,
            "hasQualityOptions": False,
            "hasAlternativeStreams": False,
        },
        "streams": [
            {"id": "str_local_hls", "codec": "AAC", "bitrateKbps": 128, "protocol": "hls", "hls": True}
        ],
    },
    {
        "id": "rst_local_2",
        "type": "radio",
        "title": "本地对照二台",
        "sourceId": "test:browser",
        "sourceItemId": "local-2",
        "isLive": True,
        "countryCode": "TW",
        "countryName": "台湾",
        "region": "北京",
        "city": "",
        "languages": ["中文"],
        "genres": ["新闻"],
        "frequency": "FM 99.9",
        "homepage": "",
        "artwork": "",
        "description": "",
        "capabilities": {
            "seekable": False,
            "hasLyrics": False,
            "hasQualityOptions": False,
            "hasAlternativeStreams": False,
        },
        "streams": [
            {"id": "str_local_alt", "codec": "AAC", "bitrateKbps": 64, "protocol": "hls", "hls": True}
        ],
    },
]

fixtures = {
    "/api/me": {"user": {"id": "local", "username": "local"}, "csrfToken": "fixture"},
    "/api/sync": {"uid": "local", "rows": [], "cursor": 0, "more": False, "policy": None},
    "/api/privacy": {"pinSet": True, "unlocked": False},
    "/api/live/sources": {"sources": [{"id": "src", "name": "测试直播"}]},
    "/api/live/catalog": {
        "source": {"id": "src", "name": "测试直播"},
        "groups": [{"name": "频道", "count": 1}],
        "channels": [{"id": "test-tv", "title": "验证频道", "name": "验证频道", "group": "频道", "lineCount": 1}],
    },
    "/api/radio/catalog": {
        "stations": stations,
        "facets": {"countries": ["中国", "台湾"], "languages": ["中文"], "genres": ["音乐", "新闻"]},
        "generatedAt": "2026-12-25T00:00:00.000Z",
    },
    "/api/radio/facets": {
        "countries": [{"code": "CN", "name": "中国"}, {"code": "US", "name": "美国"}],
        "languages": ["中文", "English"],
        "genres": ["音乐", "新闻"],
    },
    "/api/epg": {"programmes": []},
    "/api/health": {},
    "/api/hpp": {"plugins": []},
    "/api/vod/sources": {"sources": []},
}

radio_playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(40):
    radio_playlist += "#EXTINF:2.000000,\n"
    radio_playlist += f"/p/radio-demo{index % 2}.ts?n={index}\n"
radio_playlist += "#EXT-X-ENDLIST\n"


def current_radio_lease():
    for event in reversed(events):
        if event["type"] == "play" and event.get("audioType") == "radio":
            return event.get("leaseId")
    return None


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/play":
        body = request.post_data_json or {}
        if body.get("audioType") == "radio":
            lease = body.get("leaseId") or "lease-radio-1"
            events.append({"type": "play", "audioType": "radio", "itemId": body.get("itemId"), "leaseId": lease})
            grants.append(path)
            return route.fulfill(json={
                "url": "/p/radio-demo.m3u8?ticket=" + str(len(grants)),
                "leaseId": lease,
                "kind": "hls",
                "lineIndex": 0,
                "lineCount": 1,
                "streamId": body.get("streamId"),
                "expiresAt": 4102444800000,
                "leaseExpiresAt": 4102444800000,
            })
        lease = body.get("leaseId") or "lease-video-1"
        events.append({"type": "play", "audioType": "video", "channelId": body.get("channelId"), "leaseId": lease})
        grants.append(path)
        return route.fulfill(json={
            "url": "/p/demo.m3u8?ticket=" + str(len(grants)),
            "leaseId": lease,
            "kind": "hls",
            "lineIndex": 0,
            "lineCount": 1,
            "expiresAt": 4102444800000,
        })
    if path == "/api/play/renew":
        body = request.post_data_json or {}
        events.append({"type": "renew", "leaseId": body.get("leaseId")})
        return route.fulfill(json={"leaseId": body.get("leaseId"), "leaseExpiresAt": 4102444800000})
    if path == "/api/play/stop":
        body = request.post_data_json or {}
        events.append({"type": "stop", "leaseId": body.get("leaseId")})
        return route.fulfill(json={"ok": True})
    if path == "/api/radio/health":
        body = request.post_data_json or {}
        events.append({"type": "health", "stationId": body.get("stationId"), "streamId": body.get("streamId")})
        return route.fulfill(json={"health": {
            "stationId": body.get("stationId"),
            "streamId": body.get("streamId"),
            "status": "ok",
            "checkedAt": 1798200000000,
            "latencyMs": 128,
            "httpStatus": 200,
            "errorCode": None,
            "cached": False,
        }})
    if path == "/api/play/started":
        body = request.post_data_json or {}
        events.append({"type": "started", "kind": body.get("kind")})
        return route.fulfill(json={"ok": True})
    if path == "/p/radio-demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=radio_playlist)
    if path in ("/p/radio-demo0.ts", "/p/radio-demo1.ts"):
        file = root / "examples" / Path(path).name.replace("radio-", "")
        return route.fulfill(status=200, content_type="video/mp2t", path=file)
    if path == "/p/demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", path=root / "examples/demo.m3u8")
    if path in ("/p/demo0.ts", "/p/demo1.ts"):
        return route.fulfill(status=200, content_type="video/mp2t", path=root / "examples" / Path(path).name)
    if path == "/api/radio/search":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        events.append({
            "type": "search",
            "q": query.get("q", ""),
            "language": query.get("language", ""),
            "genre": query.get("genre", ""),
            "countryCode": query.get("countryCode", ""),
        })
        return route.fulfill(json={
            "stations": [{
                "id": "rst_online_1",
                "type": "radio",
                "title": "在线搜索台",
                "sourceId": "radio-browser",
                "sourceItemId": "online-1",
                "isLive": True,
                "countryCode": "US",
                "countryName": "美国",
                "region": "海外",
                "city": "",
                "languages": ["English"],
                "genres": ["news"],
                "frequency": "",
                "homepage": "",
                "artwork": "/api/radio/art/rst_online_1",
                "description": "",
                "capabilities": {
                    "seekable": False,
                    "hasLyrics": False,
                    "hasQualityOptions": False,
                    "hasAlternativeStreams": False,
                },
                "streams": [{"id": "str_online", "codec": "AAC", "bitrateKbps": 128, "protocol": "hls", "hls": True}],
            }],
            "page": 1,
            "limit": 16,
            "hasMore": False,
            "unsupportedCount": 0,
            "stale": False,
            "source": "radio-browser",
        })
    if path == "/api/radio/art/rst_online_1":
        return route.fulfill(status=200, content_type="image/png", path=root / "icons/icon-192.png")
    if path.startswith("/api/"):
        return route.fulfill(json=fixtures.get(path, {}))
    if path in ("/radio", "/live", "/vod", "/login", "/admin"):
        return route.fulfill(status=200, content_type="text/html", path=root / "index.html")
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def no_sensitive_storage(page):
    snapshot = page.evaluate("JSON.stringify([history.state, location.href, Object.entries(localStorage)])")
    assert "/p/" not in snapshot, snapshot
    assert "lease-radio" not in snapshot and "lease-video" not in snapshot, snapshot
    assert "radio-demo" not in snapshot, snapshot


def check_browser(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(9000)

    page.goto("http://localhost/radio")
    page.locator(".radio-station-card").first.wait_for()
    assert page.locator(".radio-station-card").count() == 2
    assert "本地 HLS 对照台" in page.locator(".radio-app").inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    no_sensitive_storage(page)
    assert not any(e["type"] == "search" for e in events)

    assert page.locator(".radio-category-card").count() == 0
    assert page.locator('[data-radio-group="categories"]').is_visible()
    assert page.locator('[data-radio-group="regions"]').is_visible()
    local_grid_cards = page.locator(".radio-stations:not(.radio-online) > .radio-grid .radio-station-card")

    music_node = page.locator('[data-radio-category="音乐"]').first
    music_node.click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 1")
    assert music_node.get_attribute("aria-current") == "true"
    assert "本地 HLS 对照台" in local_grid_cards.first.inner_text()
    assert "内容分类：音乐" in page.locator('[data-radio-filter-chip="node"]').inner_text()
    page.wait_for_timeout(450)
    music_search = [e for e in events if e["type"] == "search"][-1]
    assert music_search["genre"] == "音乐" and music_search["countryCode"] == "", music_search
    page.locator('[data-radio-scope="recommended"]').click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 2")

    page.locator('[data-radio-branch-toggle="region:domestic"]').click()
    page.locator('[data-radio-region-key="河北"]').click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 1")
    assert "本地 HLS 对照台" in local_grid_cards.first.inner_text()
    assert "地区：国内 › 河北" in page.locator('[data-radio-filter-chip="node"]').inner_text()
    page.wait_for_timeout(450)
    region_search = [e for e in events if e["type"] == "search"][-1]
    assert region_search["countryCode"] == "CN" and region_search["genre"] == "", region_search
    page.locator('[data-radio-scope="recommended"]').click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 2")
    print("PASS left directory two-level category/region tree filters and breadcrumb chips")

    page.locator('[data-radio-action="health"]').first.click()
    page.wait_for_function("document.querySelector('[data-radio-health-status]')?.textContent.includes('线路可用')")
    health_event = next(e for e in events if e["type"] == "health")
    assert health_event["stationId"] == "rst_local_1", health_event
    assert health_event["streamId"] == "str_local_hls", health_event
    assert "128 ms" in page.locator('[data-radio-health-status]').first.inner_text()
    print("PASS on-demand radio health check shows sanitized latency")

    page.locator(".radio-station-card").first.click()
    audio = page.locator("audio[data-mytv-audio]")
    audio.wait_for(state="attached")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 2")
    dock = page.locator('[data-audio-dock="true"]')
    dock.wait_for(state="visible")
    assert "正在播放" in dock.inner_text() or "正在缓冲" in dock.inner_text()
    page.wait_for_function("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === '本地 HLS 对照台'")
    print("PASS radio card → unified audio session → HLS decode and metadata")

    # Three ten-second windows prove sustained progress across the 30s boundary.
    for boundary in (12, 22, 32):
        page.wait_for_function(f"document.querySelector('audio[data-mytv-audio]').currentTime >= {boundary}", timeout=20000)
    assert any(e["type"] == "started" and e["kind"] == "radio" for e in events)
    print("PASS local HLS audio progressed continuously past 30s")

    before_route = page.locator("audio[data-mytv-audio]").evaluate("a => a.currentTime")
    stops_before_route = sum(1 for e in events if e["type"] == "stop")
    page.locator("#nav-live").click()
    page.locator('[data-action=play-channel]').first.wait_for()
    page.wait_for_timeout(1800)
    after_route = page.locator("audio[data-mytv-audio]").evaluate("a => a.currentTime")
    assert after_route > before_route + 1.2, (before_route, after_route)
    assert sum(1 for e in events if e["type"] == "stop") == stops_before_route
    assert page.locator('[data-audio-dock="true"]').is_visible()
    print("PASS radio survives route change to live without pausing or releasing")

    before_video = len(events)
    page.locator('[data-action=play-channel]').first.click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]')?.paused === true")
    page.wait_for_timeout(300)
    tail = events[before_video:]
    stop_index = next((i for i, e in enumerate(tail) if e["type"] == "stop" and str(e.get("leaseId", "")).startswith("lease-radio")), -1)
    video_index = next((i for i, e in enumerate(tail) if e["type"] == "play" and e.get("audioType") == "video"), -1)
    assert stop_index >= 0, tail
    assert video_index > stop_index, tail
    assert "已暂停" in page.locator('[data-audio-dock="true"]').inner_text()
    print("PASS video start releases radio lease before requesting the video lease")

    before_audio_resume = len(events)
    page.locator('[data-audio-action="toggle-play"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 1 && !document.querySelector('audio[data-mytv-audio]').paused")
    resume_tail = events[before_audio_resume:]
    video_stop = next((i for i, e in enumerate(resume_tail) if e["type"] == "stop" and str(e.get("leaseId", "")).startswith("lease-video")), -1)
    audio_play = next((i for i, e in enumerate(resume_tail) if e["type"] == "play" and e.get("audioType") == "radio"), -1)
    assert video_stop >= 0 and audio_play > video_stop, resume_tail
    assert page.locator("#video-player").evaluate("v => v.paused && !v.getAttribute('src')")
    page.locator('[data-audio-action="stop"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'idle'")
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.surface === 'stopped'")
    print("PASS starting audio on live page stops video and releases its lease first")

    page.locator("#nav-radio").click()
    page.locator(".radio-station-card").first.wait_for()
    dock = page.locator('[data-audio-dock="true"]')
    assert dock.is_visible()
    assert dock.locator(".audio-dock-launcher").is_visible()
    assert not dock.locator(".audio-dock-bar").is_visible()
    # Hovering the floating pill expands the compact control surface.
    page.mouse.move(1, 1)
    pill = dock.locator(".audio-dock-launcher").bounding_box()
    assert pill is not None
    page.mouse.move(pill["x"] + pill["width"] / 2, pill["y"] + pill["height"] / 2)
    dock.locator(".audio-dock-bar").wait_for(state="visible")
    assert "本地 HLS 对照台" in dock.inner_text()
    page.locator('[data-audio-action="toggle-play"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 1 && !document.querySelector('audio[data-mytv-audio]').paused")
    assert dock.get_attribute("data-surface") == "full"
    page.locator('[data-audio-action="stop"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'idle'")
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.surface === 'stopped'")
    assert dock.is_visible()
    assert dock.locator(".audio-dock-launcher").is_visible()
    assert not dock.locator(".audio-dock-bar").is_visible()
    assert page.locator("audio[data-mytv-audio]").evaluate("a => a.paused && !a.getAttribute('src')")
    assert sum(1 for e in events if e["type"] == "stop") >= 2
    print("PASS back to radio, resume with fresh resolve, stop clears media and releases")

    assert not any(e["type"] == "search" and e.get("q") for e in events)
    page.locator(".radio-search-input").fill("news")
    online_card = page.locator(".radio-online-grid .radio-station-card").first
    online_card.wait_for()
    assert any(e["type"] == "search" and e.get("q") == "news" for e in events)
    assert "在线目录" in page.locator(".radio-online").inner_text()
    assert page.locator(".radio-online img").count() == 1
    online_card.click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 1 && !document.querySelector('audio[data-mytv-audio]').paused")
    page.wait_for_function("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === '在线搜索台'")
    page.locator('[data-audio-action="stop"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'idle'")
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.surface === 'stopped'")
    assert page.locator('[data-audio-dock="true"] .audio-dock-launcher').is_visible()
    assert not page.locator('[data-audio-dock="true"] .audio-dock-bar').is_visible()
    print("PASS on-demand online search, artwork proxy, stale-free result playback and no initial external request")

    page.set_viewport_size({"width": 390, "height": 844})
    page.reload()
    page.locator(".radio-station-card").first.wait_for()
    assert not page.locator(".radio-sidebar").is_visible()
    drawer = page.locator('[data-radio-action="toggle-directory"]')
    assert drawer.is_visible()
    assert drawer.get_attribute("aria-expanded") == "false"
    drawer.click()
    assert page.locator(".radio-sidebar").is_visible()
    assert drawer.get_attribute("aria-expanded") == "true"
    assert page.evaluate("!!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.radio-sidebar'))")
    page.locator('[data-radio-category="音乐"]').first.click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 1")
    assert drawer.get_attribute("aria-expanded") == "false"
    assert not page.locator(".radio-sidebar").is_visible()
    assert page.evaluate("document.activeElement === document.querySelector('[data-radio-action=toggle-directory]')")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    drawer.click()
    page.locator('[data-radio-scope="recommended"]').click()
    page.wait_for_function("document.querySelectorAll('.radio-stations:not(.radio-online) > .radio-grid .radio-station-card').length === 2")
    assert drawer.get_attribute("aria-expanded") == "false"
    print("PASS mobile directory drawer opens two-level tree, filters and closes on selection")

    page.locator(".radio-station-card").first.click()
    page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    assert page.locator('[data-audio-action="expand"]').get_attribute("aria-expanded") == "false"
    page.locator('[data-audio-action="expand"]').click()
    assert page.locator('[data-audio-action="expand"]').get_attribute("aria-expanded") == "true"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    # Stopping on mobile collapses the wide bar into the corner pill without overflowing.
    page.locator('[data-audio-action="stop"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.surface === 'stopped'")
    assert page.locator(".audio-dock-launcher").is_visible()
    assert not page.locator(".audio-dock-bar").is_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    no_sensitive_storage(page)
    print("PASS mobile radio layout, expandable dock and no sensitive browser state")
    assert not errors, errors
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
