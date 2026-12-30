"""Local browser regression for live-source governance.

All network traffic is intercepted. The media endpoint is the checked-in demo
HLS/TS fixture, so the test never contacts a real source, database, or origin.
"""
import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
events = []
errors = []
requests = []
state = {"refresh_phase": 0, "fail_source_a": False, "fail_contributions": False,
         "hold_next_play": False, "pending_play_route": None, "old_grant_media_requested": False,
         "force_all_play_fail": False, "fail_plugin_status": False,
         "plugin_status": {"lx": "missing", "hghub": "https"}}

playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(60):
    playlist += "#EXTINF:2.000000,\n"
    playlist += f"demo{index % 2}.ts\n"
playlist += "#EXT-X-ENDLIST\n"

sources_v1 = [
    {"id": "src_a", "name": "甲源", "channelCount": 2, "versionId": "va1"},
    {"id": "src_b", "name": "乙源", "channelCount": 1, "versionId": "vb1"},
]
sources_v2 = [
    {**sources_v1[0], "versionId": "va2"},
    {**sources_v1[1], "versionId": "vb2"},
    {"id": "src_c", "name": "丙源", "channelCount": 1, "versionId": "vc1"},
]


def catalog(source_id: str, phase: int):
    sources = sources_v1 if phase == 0 else sources_v2
    if source_id == "src_a":
        return {
            "source": sources[0],
            "groups": [{"name": "央视频道", "count": 1}, {"name": "地方频道", "count": 1}],
            "channels": [
                {
                    "id": "a-cctv" if phase == 0 else "a-cctv-v2",
                    "group": "央视频道",
                    "name": "CCTV-1 综合",
                    "title": "CCTV-1 综合",
                    "logo": "",
                    "lineCount": 2,
                    "lineKeys": ["shared", "a-only"] if phase == 0 else ["a-only", "shared"],
                    "lineKinds": ["hls", "hls"],
                },
                {
                    "id": "a-exclusive" if phase == 0 else "a-exclusive-v2",
                    "group": "地方频道",
                    "name": "甲独有",
                    "title": "甲独有",
                    "logo": "",
                    "lineCount": 1,
                    "lineKeys": ["a-exclusive"],
                    "lineKinds": ["hls"],
                },
            ],
        }
    if source_id == "src_b":
        return {
            "source": sources[1],
            "groups": [{"name": "央视频道", "count": 1}],
            "channels": [{
                "id": "b-cctv" if phase == 0 else "b-cctv-v2",
                "group": "央视频道",
                "name": "CCTV1",
                "title": "CCTV1",
                "logo": "",
                "lineCount": 2,
                "lineKeys": ["shared", "b-only"],
                "lineKinds": ["hls", "hls"],
            }],
        }
    return None


admin_sources = [
    {
        "id": "src_a", "type": "live", "adapter": "m3u", "name": "甲源", "inputKind": "url",
        "remoteUrl": None, "enabled": True, "priority": 10, "isDefault": True,
        "versionId": "ver_a", "channelCount": 1, "urlCount": 2, "lastStatus": "ok",
        "lastError": None, "createdAt": 1, "updatedAt": 1,
        "versions": [{"id": "ver_a", "format": "m3u", "channelCount": 1, "urlCount": 2, "createdAt": 1}],
    },
    {
        "id": "src_b", "type": "live", "adapter": "m3u", "name": "乙源", "inputKind": "url",
        "remoteUrl": None, "enabled": True, "priority": 20, "isDefault": False,
        "versionId": "ver_b", "channelCount": 1, "urlCount": 2, "lastStatus": "ok",
        "lastError": None, "createdAt": 1, "updatedAt": 1,
        "versions": [{"id": "ver_b", "format": "m3u", "channelCount": 1, "urlCount": 2, "createdAt": 1}],
    },
    {
        "id": "src_c", "type": "live", "adapter": "m3u", "name": "丙源", "inputKind": "url",
        "remoteUrl": None, "enabled": False, "priority": 30, "isDefault": False,
        "versionId": "ver_c", "channelCount": 1, "urlCount": 1, "lastStatus": "error",
        "lastError": "读取 https://secret.example/private?token=xyz 超时", "createdAt": 1, "updatedAt": 1,
        "versions": [{"id": "ver_c", "format": "m3u", "channelCount": 1, "urlCount": 1, "createdAt": 1}],
    },
]

contributions = {
    "summary": {
        "sourceCount": 3, "enabledSourceCount": 2, "channelCount": 2,
        "rawLineCount": 4, "uniqueLineCount": 3, "duplicateLineCount": 1,
    },
    "sources": [
        {"id": "src_a", "name": "甲源", "enabled": True, "priority": 10, "isDefault": True,
         "channelCount": 1, "urlCount": 2, "uniqueUrlCount": 2, "uniqueChannelCount": 1,
         "uniqueLineCount": 1, "duplicateRate": 0.5, "lastStatus": "ok", "lastError": None},
        {"id": "src_b", "name": "乙源", "enabled": True, "priority": 20, "isDefault": False,
         "channelCount": 1, "urlCount": 2, "uniqueUrlCount": 2, "uniqueChannelCount": 0,
         "uniqueLineCount": 1, "duplicateRate": 0.5, "lastStatus": "ok", "lastError": None},
        {"id": "src_c", "name": "丙源", "enabled": False, "priority": 30, "isDefault": False,
         "channelCount": 1, "urlCount": 1, "uniqueUrlCount": 1, "uniqueChannelCount": 1,
         "uniqueLineCount": 1, "duplicateRate": 0, "lastStatus": "error",
         "lastError": "读取 https://secret.example/private?token=xyz 超时"},
    ],
}

admin_hpp_plugins = [
    {"id": "hpp-normal-a", "name": "普通甲插件", "version": "1.2.3", "enabled": True, "reviewedRating": "general"},
    {"id": "hpp-normal-b", "name": "普通乙插件", "version": "2.0.0", "enabled": False, "reviewedRating": "general"},
    {"id": "hpp-private", "name": "PRIVATE_HPP_ENTRY", "version": "PRIVATE_HPP_VERSION", "enabled": True, "reviewedRating": "adult"},
]

preview = {
    "format": "m3u",
    "channelCount": 318,
    "urlCount": 422,
    "groups": [{"name": "央视", "count": 18}],
    "warnings": [],
    "sample": [{"group": "央视", "title": "CCTV-5+", "lineCount": 11}],
    "incremental": {
        "baselineSourceCount": 4,
        "channelCount": 318,
        "urlCount": 422,
        "uniqueUrlCount": 417,
        "matchedChannelCount": 312,
        "newChannelCount": 6,
        "internalDuplicateUrlCount": 5,
        "existingDuplicateUrlCount": 393,
        "newUniqueUrlCount": 24,
        "resourceDuplicateRate": 0.9424,
        "highDuplication": True,
        "duplicateChannels": [{
            "groupName": "央视", "title": "CCTV-5+", "lineCount": 11,
            "uniqueLineCount": 11, "existingUniqueLineCount": 10,
        }],
    },
}

fixtures = {
    "/api/me": {"user": {"id": "local", "username": "local", "role": "admin"}, "csrfToken": "fixture", "expiresAt": 4102444800000},
    "/api/sync": {"uid": "local", "rows": [], "cursor": 0, "more": False, "policy": None},
    "/api/privacy": {"pinSet": True, "unlocked": False},
    "/api/epg": {"programmes": []},
    "/api/health": {},
    "/api/hpp": {"plugins": []},
    "/api/admin/hpp": {"plugins": admin_hpp_plugins},
    "/api/admin/vod-sources": {"sources": []},
    "/api/subscriptions": {"subscriptions": []},
    "/api/admin/users": {"users": []},
}


def error_response(route, message: str, status: int = 503):
    route.fulfill(status=status, json={"error": {"code": "fixture_error", "message": message}})


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    requests.append({"method": request.method.upper(), "host": url.hostname or "", "path": path, "query": url.query})
    if url.hostname != "localhost":
        return route.abort()

    if path == "/api/live/sources":
        return route.fulfill(json={
            "sources": sources_v1 if state["refresh_phase"] == 0 else sources_v2,
            "defaultSourceId": "src_a",
        })
    if path == "/api/live/catalog":
        source_id = (parse_qs(url.query).get("sourceId") or [""])[0]
        if source_id == "src_c":
            return error_response(route, "上游目录暂时不可用")
        if source_id == "src_a" and state["fail_source_a"]:
            return error_response(route, "甲源目录超时")
        data = catalog(source_id, 0 if state["refresh_phase"] == 0 else 1)
        if data is None:
            return error_response(route, "目录不存在", 404)
        return route.fulfill(json=data)

    if path == "/api/play":
        body = request.post_data_json or {}
        channel_id = str(body.get("channelId") or "")
        line_index = int(body.get("lineIndex") or 0)
        lease = body.get("leaseId") or f"lease-video-{len(events) + 1}"
        events.append({"type": "play", "channelId": channel_id, "lineIndex": line_index, "leaseId": lease})
        if state["force_all_play_fail"]:
            return error_response(route, "上游播放失败", 502)
        if state["hold_next_play"] and channel_id == "a-cctv" and line_index == 1:
            state["hold_next_play"] = False
            state["pending_play_route"] = route
            return
        if channel_id == "a-cctv" and line_index == 0:
            return route.fulfill(json={
                "url": "/p/fail.mp4?ticket=1", "leaseId": lease, "kind": "progressive",
                "lineIndex": 0, "lineCount": 2, "expiresAt": 4102444800000,
            })
        return route.fulfill(json={
            "url": f"/p/demo.m3u8?ticket={len(events)}", "leaseId": lease, "kind": "hls",
            "lineIndex": line_index, "lineCount": 2, "expiresAt": 4102444800000,
        })
    if path == "/api/play/stop":
        body = request.post_data_json or {}
        events.append({"type": "stop", "leaseId": body.get("leaseId")})
        return route.fulfill(json={})
    if path == "/api/play/started":
        body = request.post_data_json or {}
        events.append({"type": "started", "kind": body.get("kind")})
        return route.fulfill(json={})

    if path == "/p/fail.mp4":
        return route.fulfill(status=404, content_type="text/plain", body="not found")
    if path == "/p/old-grant.m3u8":
        state["old_grant_media_requested"] = True
        return route.fulfill(status=404, content_type="text/plain", body="old grant")
    if path == "/p/demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=playlist)
    if path in ("/p/demo0.ts", "/p/demo1.ts"):
        return route.fulfill(status=200, content_type="video/mp2t", path=str(root / "examples" / Path(path).name))

    if path == "/api/admin/sources":
        return route.fulfill(json={"sources": admin_sources})
    if path == "/api/admin/sources/contributions":
        if state["fail_contributions"]:
            return error_response(route, "读取 https://secret.example/contrib?token=abc 失败")
        return route.fulfill(json=contributions)
    if path == "/api/admin/sources/preview":
        events.append({"type": "preview", "body": request.post_data_json or {}})
        return route.fulfill(json=preview)
    if path == "/api/admin/sources/inspect":
        return route.fulfill(json={"kind": "unknown", "warnings": [], "entries": []})
    if path == "/api/admin/integrations/plugin-status":
        if request.method.upper() != "GET":
            return route.fulfill(status=405, json={"error": {"code": "method_not_allowed", "message": "只读状态接口不接受写入"}})
        if state["fail_plugin_status"]:
            return error_response(route, "PLUGIN_STATUS_RAW_ERROR https://secret.example/plugin-status?token=raw-plugin-token 失败")
        return route.fulfill(json=state["plugin_status"])

    if path in fixtures:
        return route.fulfill(json=fixtures[path])
    if path.startswith("/api/"):
        return route.fulfill(json={})

    if path in ("/live", "/radio", "/vod", "/login", "/admin"):
        return route.fulfill(status=200, content_type="text/html", path=str(root / "index.html"))
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=str(file))
    return route.abort()


PLUGIN_STATUS_PATH = "/api/admin/integrations/plugin-status"


def plugin_status_requests():
    return [entry for entry in requests if entry["path"] == PLUGIN_STATUS_PATH]


def assert_plugin_status_get(baseline: int):
    tail = requests[baseline:]
    assert all(entry["host"] == "localhost" for entry in tail), tail
    calls = [entry for entry in tail if entry["path"].startswith(("/api/", "/p/"))]
    expected = {"method": "GET", "host": "localhost", "path": PLUGIN_STATUS_PATH, "query": ""}
    assert calls == [expected], calls


def assert_overview_clean(page):
    text = page.locator("#source-overview").text_content() or ""
    assert not re.search(
        r"PRIVATE_HPP|secret\.example|PLUGIN_STATUS_RAW_ERROR|raw-plugin-token|fixture_error",
        text,
    ), text


def check_live(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(15000)

    page.goto("http://localhost/live")
    page.locator('[data-action="play-channel"]').first.wait_for()
    meta = page.locator("#source-meta")
    assert "2/2 个直播源" in meta.inner_text(), meta.inner_text()
    assert "2 个频道" in meta.inner_text(), meta.inner_text()
    assert "原始" not in page.locator("#channel-list").inner_text()
    assert "独立" not in page.locator("#channel-list").inner_text()
    assert "去重" not in page.locator("#channel-list").inner_text()
    assert page.locator(".channel-lines").count() == 0
    assert page.locator(".live-route option").count() == 0
    print("PASS live page renders merged line statistics before playback")

    page.locator('[data-action="play-channel"]').first.click()
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.6", timeout=15000)
    play_events = [event for event in events if event["type"] == "play"]
    assert any(event["channelId"] == "a-cctv" and event["lineIndex"] == 0 for event in play_events), play_events
    assert any(event["channelId"] == "a-cctv" and event["lineIndex"] == 1 for event in play_events), play_events
    assert not any(event["channelId"] == "b-cctv" and event["lineIndex"] == 0 for event in play_events), play_events
    print("PASS failed first line skips a cross-source duplicate and advances to the unique line")

    picker = page.locator(".live-route")
    picker.wait_for(state="visible")
    values = picker.locator("option").evaluate_all("(options) => options.map((option) => option.value)")
    assert values == ["0:0", "0:1", "1:1"], values
    assert picker.locator("option").count() == 3
    picker.select_option("1:1")
    page.wait_for_function("Array.from(document.querySelectorAll('#video-player')).length > 0")
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.4", timeout=15000)
    assert any(event["type"] == "play" and event["channelId"] == "b-cctv" and event["lineIndex"] == 1 for event in events)
    print("PASS picker deduplicates lineKeys but sends the original source-local lineIndex")

    before_refresh_events = len(events)
    state["refresh_phase"] = 1
    page.locator("#live-refresh-btn").click()
    page.wait_for_function("document.querySelector('#source-meta').textContent.includes('未加载：丙源')")
    page.wait_for_function("document.querySelector('[data-action=play-channel][aria-current=true]')?.dataset.channelId === 'a-cctv-v2'")
    page.wait_for_timeout(1200)
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.8")
    tail = events[before_refresh_events:]
    assert not any(event["type"] == "play" for event in tail), tail
    assert not any(event["type"] == "stop" for event in tail), tail
    meta_after = meta.inner_text()
    assert "2/3 个直播源" in meta_after and "未加载：丙源" in meta_after, meta_after
    assert "2 个频道" in meta_after, meta_after
    assert "原始" not in page.locator("#channel-list").inner_text()
    assert "独立" not in page.locator("#channel-list").inner_text()
    print("PASS refreshing catalog preserves playback across channel-id replacement and reports the failed source")

    page.locator('[data-action="play-channel"]', has_text="甲独有").click()
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.4", timeout=15000)
    assert any(event["type"] == "play" and event["channelId"] == "a-exclusive-v2" and event["lineIndex"] == 0 for event in events)
    before_partial_events = len(events)
    state["refresh_phase"] = 2
    state["fail_source_a"] = True
    page.locator("#live-refresh-btn").click()
    page.wait_for_function("document.querySelector('#source-meta').textContent.includes('未加载：甲源、丙源')")
    page.wait_for_function("document.querySelector('[data-action=play-channel][aria-current=true]')?.dataset.channelId === 'a-exclusive-v2'")
    page.wait_for_timeout(1200)
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.8")
    partial_tail = events[before_partial_events:]
    assert not any(event["type"] == "play" for event in partial_tail), partial_tail
    assert not any(event["type"] == "stop" for event in partial_tail), partial_tail
    partial_meta = meta.inner_text()
    assert "1/3 个直播源" in partial_meta and "未加载：甲源、丙源" in partial_meta, partial_meta
    print("PASS partial source failure keeps the cached catalog and active playback instead of treating it as channel deletion")

    page.get_by_role("button", name="＋ 分屏").click()
    page.locator(".live-picker").wait_for(state="visible")
    page.locator(".live-picker button", has_text="CCTV-1").click()
    page.locator(".live-mini video").wait_for(state="attached")
    page.wait_for_function("document.querySelector('.live-mini video').currentTime > 0.4", timeout=15000)
    before_split_refresh = len(events)
    page.locator("#live-refresh-btn").click()
    page.wait_for_function("document.querySelector('#source-meta').textContent.includes('未加载：甲源、丙源')")
    page.wait_for_timeout(1200)
    assert page.locator(".live-mini").count() == 1
    page.wait_for_function("document.querySelector('.live-mini video').currentTime > 0.8")
    split_tail = events[before_split_refresh:]
    assert not any(event["type"] == "play" for event in split_tail), split_tail
    assert not any(event["type"] == "stop" for event in split_tail), split_tail
    print("PASS healthy split-screen playback survives catalog refresh without reopening or releasing leases")

    browser.close()


def check_live_races(engine):
    events.clear()
    state.update({
        "refresh_phase": 0, "fail_source_a": False, "hold_next_play": False,
        "pending_play_route": None, "old_grant_media_requested": False, "force_all_play_fail": False,
    })
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(15000)

    page.goto("http://localhost/live")
    page.locator('[data-action="play-channel"]').first.wait_for()
    state["hold_next_play"] = True
    page.locator('[data-action="play-channel"]').first.click()
    for _ in range(100):
        if state["pending_play_route"] is not None:
            break
        page.wait_for_timeout(50)
    assert state["pending_play_route"] is not None, events
    state["refresh_phase"] = 1
    page.locator("#live-refresh-btn").click()
    page.wait_for_function("document.querySelector('#source-meta').textContent.includes('未加载：丙源')")
    pending = state["pending_play_route"]
    state["pending_play_route"] = None
    pending.fulfill(json={
        "url": "/p/old-grant.m3u8?ticket=old", "leaseId": "lease-old-grant",
        "kind": "hls", "lineIndex": 1, "lineCount": 2, "expiresAt": 4102444800000,
    })
    page.wait_for_function("document.querySelector('#video-player').currentTime > 0.4", timeout=15000)
    assert state["old_grant_media_requested"] is False
    assert any(event["type"] == "play" and event["channelId"] == "a-cctv-v2" and event["lineIndex"] == 0 for event in events), events
    print("PASS in-flight playback grant is discarded after catalog remap and re-resolved on the new channel id")

    events.clear()
    state.update({
        "refresh_phase": 0, "fail_source_a": False, "hold_next_play": False,
        "pending_play_route": None, "old_grant_media_requested": False, "force_all_play_fail": True,
    })
    # The all-lines-fail scenario starts with a fresh session catalog.
    page.close()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(15000)
    page.goto("http://localhost/live")
    page.locator('[data-action="play-channel"]').first.wait_for()
    page.locator('[data-action="play-channel"]').first.click()
    page.wait_for_function(
        "document.querySelector('#player-status').textContent.includes('已尝试 3 条线路')"
        " && document.querySelector('#player-status-row').dataset.state === 'error'"
    )
    counts = {}
    for event in events:
        if event["type"] != "play":
            continue
        key = (event["channelId"], event["lineIndex"])
        counts[key] = counts.get(key, 0) + 1
    assert counts.get(("b-cctv", 0), 0) == 0, counts
    assert counts.get(("a-cctv", 0), 0) == 2, counts
    assert counts.get(("a-cctv", 1), 0) == 2, counts
    assert counts.get(("b-cctv", 1), 0) == 2, counts
    print("PASS retry rounds retry each unique line once and never repeat a duplicate copy from another source")

    browser.close()


def check_admin(engine):
    requests.clear()
    state.update({
        "fail_contributions": False, "fail_plugin_status": False,
        "plugin_status": {"lx": "missing", "hghub": "https"},
    })
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(15000)

    page.goto("http://localhost/admin?tab=sources")
    page.locator("#source-contributions .source-contributions-row").first.wait_for()
    page.locator("#hpp-admin-panel article[data-plugin-id='hpp-normal-a']").wait_for()
    page.locator("#plugin-status").wait_for()
    panel = page.locator("#source-contributions")
    panel_text = re.sub(r"\s+", "", panel.inner_text())
    assert "来源贡献" in panel_text
    assert "来源总数3" in panel_text, panel_text
    assert "启用来源2" in panel_text, panel_text
    assert "来源贡献汇总与独有度比较当前启用来源" in panel_text, panel_text
    assert panel.locator("tbody tr").count() == 3
    print("PASS admin source contributions render enabled-catalog summary and disabled row")

    page.locator("#source-name").fill("ZBDS-IPV4")
    page.locator('input[name="inputKind"][value="text"]').check()
    page.locator("#source-text").fill("#EXTM3U\n#EXTINF:-1,CCTV-1\nhttps://media.example/one.m3u8\n")
    page.locator("#source-preview-btn").click()
    preview_root = page.locator("#source-preview-result")
    preview_root.locator(".live-source-insights").wait_for()
    preview_text = preview_root.inner_text()
    assert "增量分析" in preview_text
    assert "实际新增频道" in preview_text and "6" in preview_text
    assert "实际新增独立地址" in preview_text and "24" in preview_text
    assert "94.24%" in preview_text, preview_text
    assert "高重复警告" in preview_text, preview_text
    assert "https://media.example" not in page.locator("body").inner_text()
    print("PASS preview shows incremental channels/addresses and the 94.24% high-duplication warning")

    state["fail_contributions"] = True
    panel.locator('[data-source-contributions-action="refresh"]').click()
    page.wait_for_function("document.querySelector('#source-contributions [data-source-contributions-role=feedback]').textContent.includes('当前数据保持不变')")
    assert panel.locator("tbody tr").count() == 3
    assert "甲源" in panel.inner_text() and "乙源" in panel.inner_text()
    assert "secret.example" not in panel.inner_text()
    print("PASS contribution refresh failure keeps the previous table and redacts the error")

    state["fail_contributions"] = False
    assert all(entry["host"] == "localhost" for entry in requests), requests
    assert sum(entry["path"] == "/api/admin/hpp" for entry in requests) == 1, requests
    assert not plugin_status_requests(), plugin_status_requests()
    assert page.locator("#plugin-status").evaluate("(node) => node.open") is False
    assert page.locator("#plugin-status-refresh").is_disabled()

    baseline = len(requests)
    page.locator("#plugin-status summary").click()
    lx = page.locator('#plugin-status [data-plugin-service="lx"]')
    hghub = page.locator('#plugin-status [data-plugin-service="hghub"]')
    page.locator('#plugin-status [data-plugin-service="lx"][data-plugin-state="missing"]').wait_for()
    page.locator('#plugin-status [data-plugin-service="hghub"][data-plugin-state="https"]').wait_for()
    assert "未配置" in lx.inner_text()
    assert "已配置（旧版 HTTPS）" in hghub.inner_text()
    assert_plugin_status_get(baseline)
    print("PASS plugin status stays lazy until expanded and loads read-only local service states")

    hpp_rows = page.locator("#source-overview-hpp-list .plugin-status-hpp-item")
    assert hpp_rows.count() == 2
    assert all(part in hpp_rows.nth(0).inner_text() for part in ("普通甲插件", "版本：1.2.3", "已启用"))
    assert all(part in hpp_rows.nth(1).inner_text() for part in ("普通乙插件", "版本：2.0.0", "已停用"))
    assert_overview_clean(page)
    print("PASS plugin overview shows ordinary HPP versions/enabled states without private entries or raw errors")

    baseline = len(requests)
    state["plugin_status"] = {"lx": "binding", "hghub": "invalid"}
    page.locator("#plugin-status-refresh").click()
    page.locator('#plugin-status [data-plugin-service="lx"][data-plugin-state="binding"]').wait_for()
    page.locator('#plugin-status [data-plugin-service="hghub"][data-plugin-state="invalid"]').wait_for()
    assert "已配置（服务绑定）" in lx.inner_text()
    assert "配置无效" in hghub.inner_text()
    assert_plugin_status_get(baseline)
    assert sum(entry["path"] == "/api/admin/hpp" for entry in requests) == 1, requests

    baseline = len(requests)
    state["fail_plugin_status"] = True
    page.locator("#plugin-status-refresh").click()
    page.locator('#plugin-status[data-plugin-status-state="error"]').wait_for()
    assert "读取失败，旧结果已清空，请重试。" in page.locator("#plugin-status-content").inner_text()
    assert page.locator("#plugin-status [data-plugin-service]").count() == 0
    assert page.locator("#plugin-status-refresh").is_enabled()
    assert "重试" in page.locator("#plugin-status-refresh").inner_text()
    assert_plugin_status_get(baseline)
    assert sum(entry["path"] == "/api/admin/hpp" for entry in requests) == 1, requests
    assert_overview_clean(page)
    state["fail_plugin_status"] = False
    print("PASS plugin status refresh updates both services and failure clears old data without leaking errors")

    requests.clear()
    state.update({"plugin_status": {"lx": "missing", "hghub": "https"}})
    page.set_viewport_size({"width": 390, "height": 844})
    page.reload()
    page.locator("#source-contributions .source-contributions-row").first.wait_for()
    page.locator("#hpp-admin-panel article[data-plugin-id='hpp-normal-a']").wait_for()
    assert not plugin_status_requests(), plugin_status_requests()
    assert sum(entry["path"] == "/api/admin/hpp" for entry in requests) == 1, requests
    assert page.locator("#plugin-status").evaluate("(node) => node.open") is False
    assert page.locator("#plugin-status-refresh").is_disabled()

    baseline = len(requests)
    page.locator("#plugin-status summary").click()
    page.locator('#plugin-status [data-plugin-service="lx"][data-plugin-state="missing"]').wait_for()
    page.locator('#plugin-status [data-plugin-service="hghub"][data-plugin-state="https"]').wait_for()
    assert_plugin_status_get(baseline)
    assert_overview_clean(page)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    print("PASS mobile expanded plugin overview has no horizontal overflow")
    assert not errors, errors
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_live(engine)
        check_live_races(engine)
        check_admin(engine)
