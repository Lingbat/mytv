"""Repeatable local /music browser check (Playwright + Chromium).

All network traffic is intercepted: /api/music/* and /api/play are mocked in
memory, and the music stream is a generated HLS playlist built from the
checked-in demo TS segments. The script never contacts a public service and
never writes a real upstream URL or playback token to disk.
"""
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
events = []
errors = []

TRACKS = [
    {
        "id": "mu_track_1",
        "protocol": "lx",
        "platform": "qishui",
        "trackId": "7711446756395255843",
        "title": "起风了",
        "artist": "买辣椒也用券",
        "album": "起风了",
        "artwork": "/icons/icon-192.png",
        "durationMs": 269000,
        "qualities": ["128k", "320k"],
    },
    {
        "id": "mu_track_2",
        "protocol": "lx",
        "platform": "tx",
        "trackId": "102442116",
        "title": "夜曲",
        "artist": "周杰伦",
        "album": "十一月的萧邦",
        "artwork": "",
        "durationMs": 226000,
        "qualities": ["128k"],
    },
    {
        "id": "mu_track_3",
        "protocol": "lx",
        "platform": "wy",
        "trackId": "186016",
        "title": "晴天",
        "artist": "周杰伦",
        "album": "叶惠美",
        "artwork": "",
        "durationMs": 269000,
        "qualities": ["320k"],
    },
]

fixtures = {
    "/api/me": {"user": {"id": "local", "username": "local"}, "csrfToken": "fixture"},
    "/api/privacy": {"pinSet": True, "unlocked": False},
    "/api/live/sources": {"sources": [{"id": "src", "name": "测试直播"}]},
    "/api/live/catalog": {
        "source": {"id": "src", "name": "测试直播"},
        "groups": [{"name": "频道", "count": 1}],
        "channels": [{"id": "test-tv", "title": "验证频道", "name": "验证频道", "group": "频道", "lineCount": 1}],
    },
    "/api/radio/catalog": {"stations": [], "facets": {"countries": [], "languages": [], "genres": []}, "generatedAt": "2026-12-25T00:00:00.000Z"},
    "/api/radio/facets": {"countries": [], "languages": [], "genres": []},
    "/api/epg": {"programmes": []},
    "/api/health": {},
    "/api/hpp": {"plugins": []},
    "/api/vod/sources": {"sources": []},
}

music_playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(40):
    music_playlist += "#EXTINF:2.000000,\n"
    music_playlist += f"/p/music-demo{index % 2}.ts?n={index}\n"
music_playlist += "#EXT-X-ENDLIST\n"


def current_music_lease():
    for event in reversed(events):
        if event["type"] == "play" and event.get("audioType") == "music":
            return event.get("leaseId")
    return None


def search_response(page_number):
    if page_number <= 1:
        return {"items": TRACKS[:2], "hasMore": True, "total": len(TRACKS)}
    return {"items": TRACKS[2:], "hasMore": False, "total": len(TRACKS)}


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/music/search":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        page_number = int(query.get("page", "1") or "1")
        record = {
            "type": "search",
            "q": query.get("q", ""),
            "page": page_number,
            "limit": query.get("limit", ""),
            "platform": query.get("platform", ""),
        }
        events.append(record)
        return route.fulfill(json=search_response(page_number))
    if path == "/api/music/playlists":
        events.append({"type": "playlists"})
        return route.fulfill(json={"playlists": [{
            "id": "pl_1",
            "title": "深夜电台",
            "description": "适合睡前的安静歌单",
            "cover": "/icons/icon-192.png",
            "trackCount": 2,
            "updatedAt": "2026-12-25T00:00:00.000Z",
        }]})
    if path == "/api/music/playlists/pl_1":
        events.append({"type": "playlist-detail", "id": "pl_1"})
        return route.fulfill(json={"playlist": {
            "id": "pl_1",
            "title": "深夜电台",
            "description": "适合睡前的安静歌单",
            "cover": "/icons/icon-192.png",
            "updatedAt": "2026-12-25T00:00:00.000Z",
            "tracks": TRACKS[:2],
        }})
    if path == "/api/play":
        body = request.post_data_json or {}
        if body.get("audioType") == "music":
            lease = body.get("leaseId") or "lease-music-1"
            events.append({
                "type": "play",
                "audioType": "music",
                "itemId": body.get("itemId"),
                "streamId": body.get("streamId"),
                "leaseId": lease,
            })
            return route.fulfill(json={
                "url": "/p/music-demo.m3u8?ticket=" + str(len(events)),
                "leaseId": lease,
                "kind": "hls",
                "lineIndex": 0,
                "lineCount": 1,
                "streamId": body.get("streamId") or "auto",
                "expiresAt": 4102444800000,
                "leaseExpiresAt": 4102444800000,
            })
        lease = body.get("leaseId") or "lease-video-1"
        events.append({"type": "play", "audioType": "video", "channelId": body.get("channelId"), "leaseId": lease})
        return route.fulfill(json={
            "url": "/p/demo.m3u8?ticket=" + str(len(events)),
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
    if path == "/api/play/started":
        body = request.post_data_json or {}
        events.append({"type": "started", "kind": body.get("kind")})
        return route.fulfill(json={"ok": True})
    if path == "/api/sync":
        if request.method == "POST":
            body = request.post_data_json or []
            return route.fulfill(json={"uid": "local", "accepted": [entry.get("stamp") for entry in body]})
        return route.fulfill(json={"uid": "local", "rows": [], "cursor": 0, "more": False, "policy": None})
    if path == "/p/music-demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=music_playlist)
    if path in ("/p/music-demo0.ts", "/p/music-demo1.ts"):
        file = root / "examples" / Path(path).name.replace("music-", "")
        return route.fulfill(status=200, content_type="video/mp2t", path=file)
    if path == "/p/demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", path=root / "examples/demo.m3u8")
    if path in ("/p/demo0.ts", "/p/demo1.ts"):
        return route.fulfill(status=200, content_type="video/mp2t", path=root / "examples" / Path(path).name)
    if path.startswith("/api/"):
        return route.fulfill(json=fixtures.get(path, {}))
    if path in ("/music", "/radio", "/live", "/vod", "/login", "/admin"):
        return route.fulfill(status=200, content_type="text/html", path=root / "index.html")
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def no_sensitive_storage(page):
    snapshot = page.evaluate("JSON.stringify([history.state, location.href, Object.entries(localStorage)])")
    assert "/p/" not in snapshot, snapshot
    assert "lease-" not in snapshot, snapshot
    assert "music-demo" not in snapshot, snapshot
    assert "ticket=" not in snapshot, snapshot


def check_browser(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(9000)

    page.goto("http://localhost/music")
    page.locator(".music-app").wait_for()
    assert page.locator("#nav-music").get_attribute("aria-current") == "page"
    assert "is-active" in (page.locator("#nav-music").get_attribute("class") or "")
    nav_ids = page.evaluate("Array.from(document.querySelectorAll('.primary-nav > *')).map(n => n.id)")
    assert nav_ids == ["nav-live", "nav-vod", "nav-radio", "nav-music", "nav-remote"], nav_ids
    assert "音乐" in page.title()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('[data-music-home]').wait_for(state="visible")
    page.locator('[data-music-home-section="playlists"]').wait_for(state="visible")
    assert not any(e["type"] == "search" for e in events)
    assert any(e["type"] == "playlists" for e in events)
    assert page.locator('[data-music-tab="home"]').get_attribute("aria-selected") == "true"
    assert page.locator('[data-music-tab="home"]').get_attribute("aria-current") == "page"
    assert "深夜电台" in page.locator('[data-music-home-section="playlists"]').inner_text()
    assert page.locator(".music-tabs").get_attribute("role") == "tablist"
    no_sensitive_storage(page)
    print("PASS /music route, home first screen, navigation position and playlist load")

    page.locator('[data-music-tab="search"]').click()
    assert page.locator('[data-music-tab="search"]').get_attribute("aria-selected") == "true"
    assert page.locator('[data-music-tab="search"]').get_attribute("aria-current") == "page"
    assert page.locator('[data-music-tab="home"]').get_attribute("aria-current") is None

    page.locator(".music-search-input").fill("周杰伦")
    page.locator(".music-search-submit").click()
    page.locator(".music-track").first.wait_for()
    search_event = [e for e in events if e["type"] == "search"][-1]
    assert search_event["q"] == "周杰伦", search_event
    assert search_event["page"] == 1 and search_event["limit"] == "20", search_event
    assert search_event["platform"] == "", search_event
    assert page.locator(".music-track").count() == 2
    first = page.locator('[data-music-id="mu_track_1"]')
    assert "起风了" in first.inner_text()
    assert "买辣椒也用券" in first.inner_text()
    assert "4:29" in first.inner_text()
    assert "汽水" in first.inner_text()
    assert page.locator(".music-track img").count() == 1
    page.locator('[data-music-action="load-more-search"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 3")
    paged = [e for e in events if e["type"] == "search"][-1]
    assert paged["page"] == 2, paged
    assert page.locator('[data-music-action="load-more-search"]').count() == 0
    page.locator(".music-platform-select").select_option("tx")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    platform_search = [e for e in events if e["type"] == "search"][-1]
    assert platform_search["platform"] == "tx" and platform_search["page"] == 1, platform_search
    page.locator(".music-platform-select").select_option("")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    print("PASS music search, platform filter and pagination")

    page.locator('[data-music-track="mu_track_1"]').click()
    page.locator("audio[data-mytv-audio]").wait_for(state="attached")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.5 && !document.querySelector('audio[data-mytv-audio]').paused")
    play_event = next(e for e in events if e["type"] == "play" and e.get("audioType") == "music")
    assert play_event["itemId"] == "mu_track_1", play_event
    assert play_event["streamId"] == "auto", play_event
    page.wait_for_function("document.querySelector('[data-music-id=mu_track_1]').getAttribute('aria-current') === 'true'")
    first = page.locator('[data-music-id="mu_track_1"]')
    assert "is-current" in (first.get_attribute("class") or "")
    assert "is-playing" in (first.get_attribute("class") or "")
    assert "播放中" in first.inner_text()
    dock = page.locator('[data-audio-dock="true"]')
    dock.wait_for(state="visible")
    assert "起风了" in dock.inner_text()
    assert page.wait_for_function("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === '起风了'")
    no_sensitive_storage(page)
    print("PASS track click writes music AudioItem queue, /api/play audioType=music and highlights playback")

    page.locator('[data-music-track="mu_track_1"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').paused === true")
    page.wait_for_function("document.querySelector('[data-music-id=mu_track_1]').textContent.includes('已暂停')")
    page.locator('[data-music-track="mu_track_1"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.5 && !document.querySelector('audio[data-mytv-audio]').paused")
    page.locator('[data-music-track="mu_track_2"]').click()
    page.wait_for_function("document.querySelector('[data-music-id=mu_track_2]').getAttribute('aria-current') === 'true'")
    second_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert second_play["itemId"] == "mu_track_2", second_play
    print("PASS pause/resume toggle and switching tracks moves highlight")

    favorite = page.locator('[data-music-favorite="mu_track_2"]')
    favorite.click()
    page.wait_for_function("document.querySelector('[data-music-favorite=mu_track_2]').getAttribute('aria-pressed') === 'true'")
    assert favorite.inner_text() == "★"
    page.locator('[data-music-tab="home"]').click()
    page.locator('[data-music-home-section="continue"]').wait_for(state="visible")
    assert "夜曲" in page.locator('[data-music-home-section="continue"]').inner_text()
    assert page.locator('[data-music-home-section="recent"]').is_visible()
    assert page.locator('[data-music-home-section="favorites"]').is_visible()
    assert page.locator('[data-music-home-section="playlists"]').is_visible()
    page.locator('[data-music-tab="favorites"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 1")
    assert "夜曲" in page.locator(".music-track").first.inner_text()
    page.locator('[data-music-favorite="mu_track_2"]').click()
    page.wait_for_function("document.querySelector('.music-empty')?.textContent.includes('还没有收藏歌曲')")
    page.locator('[data-music-tab="recent"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length >= 1")
    assert "夜曲" in page.locator(".music-track").first.inner_text()
    no_sensitive_storage(page)
    print("PASS music favorites and recent listening via AudioLibrary")

    page.locator('[data-music-tab="playlists"]').click()
    playlist_card = page.locator('[data-music-playlist="pl_1"]')
    playlist_card.wait_for()
    assert "深夜电台" in playlist_card.inner_text()
    assert "2 首" in playlist_card.inner_text()
    playlist_card.click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    banner = page.locator(".music-playlist-banner")
    assert "深夜电台" in banner.inner_text()
    assert "适合睡前的安静歌单" in banner.inner_text()
    page.locator('[data-music-track="mu_track_1"]').click()
    page.wait_for_function("document.querySelector('[data-music-id=mu_track_1]').getAttribute('aria-current') === 'true'")
    assert any(e["type"] == "playlist-detail" and e["id"] == "pl_1" for e in events)
    page.locator('[data-music-action="playlist-back"]').click()
    page.locator('[data-music-playlist="pl_1"]').wait_for()
    print("PASS shared playlist list, detail and in-playlist playback")

    page.locator('[data-music-tab="search"]').click()
    page.locator(".music-track").first.wait_for()
    stops_before_route = sum(1 for e in events if e["type"] == "stop")
    page.locator("#nav-radio").click()
    page.locator(".radio-app").wait_for()
    assert page.locator("#nav-radio").get_attribute("aria-current") == "page"
    assert page.locator("#nav-music").get_attribute("aria-current") is None
    page.wait_for_timeout(800)
    assert page.locator("audio[data-mytv-audio]").evaluate("a => !a.paused")
    assert sum(1 for e in events if e["type"] == "stop") == stops_before_route
    page.go_back()
    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-search-input").input_value() == "周杰伦"
    assert page.locator("#nav-music").get_attribute("aria-current") == "page"
    assert page.locator("audio[data-mytv-audio]").evaluate("a => !a.paused")
    print("PASS music playback survives route change and history restores search snapshot")

    page.set_viewport_size({"width": 390, "height": 844})
    page.reload()
    page.locator(".music-app").wait_for()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert page.locator(".music-search-input").is_visible()
    assert page.locator('[data-music-tab="home"]').is_visible()
    assert page.locator('[data-music-tab="playlists"]').is_visible()
    assert page.locator(".music-tabs").evaluate("el => getComputedStyle(el).overflowX") == "auto"
    page.locator(".music-search-input").fill("晴天")
    page.locator(".music-search-submit").click()
    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-track").count() == 2
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('[data-music-track="mu_track_1"]').click()
    page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    dock = page.locator('[data-audio-dock="true"]')
    assert dock.get_attribute("data-audio-kind") == "music"
    assert page.locator('[data-audio-action="stop"]').is_hidden()
    assert page.locator('[data-audio-action="favorite"]').is_visible()
    page.locator('[data-audio-action="pause"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'paused'")
    no_sensitive_storage(page)
    print("PASS mobile layout, search, playback and music dock without overflow")

    assert not errors, errors
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
