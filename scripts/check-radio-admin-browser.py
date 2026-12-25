"""Local Chromium check for the 0.14.1 radio-source admin view."""
import json
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
errors = []
requests = []
config_requests = []
preview_body = None
fail_next_refresh = False
sources = [
    {
        "id": "builtin:radio-browser:0.14.0",
        "type": "radio",
        "name": "首轮抽样电台",
        "adapter": "builtin",
        "inputKind": "builtin",
        "enabled": True,
        "priority": 10,
        "versionId": "rv_builtin",
        "versionCount": 1,
        "format": "builtin-json",
        "stationCount": 6,
        "streamCount": 6,
        "builtin": True,
        "canRefresh": False,
        "lastStatus": "ok",
        "lastError": None,
        "createdAt": 1,
        "updatedAt": 1,
        "versions": [],
    },
    {
        "id": "rsrc_url",
        "type": "radio",
        "name": "远程样例订阅",
        "adapter": "m3u",
        "inputKind": "url",
        "enabled": True,
        "priority": 100,
        "versionId": "rv_url_1",
        "versionCount": 1,
        "format": "m3u",
        "stationCount": 2,
        "streamCount": 3,
        "builtin": False,
        "canRefresh": True,
        "lastStatus": "ok",
        "lastError": None,
        "createdAt": 2,
        "updatedAt": 2,
        "versions": [],
    },
]


def intercept(route):
    global preview_body, fail_next_refresh, sources
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    body = request.post_data_json if request.post_data else None
    if path.startswith("/api/admin/radio"):
        requests.append((request.method, path, body))
    if path.startswith("/api/admin/source-config"):
        config_requests.append((request.method, path, url.query, body))
    if path == "/api/admin/radio/sources" and request.method == "GET":
        return route.fulfill(json={"sources": sources})
    if path == "/api/admin/radio/preview" and request.method == "POST":
        preview_body = body
        text = str((body or {}).get("text") or "")
        if "浏览器新版台" in text:
            return route.fulfill(json={
                "format": "m3u",
                "stationCount": 1,
                "streamCount": 1,
                "duplicateCount": 0,
                "warnings": [],
                "sample": [{"title": "浏览器新版台", "groupName": "新闻", "streamCount": 1}],
            })
        return route.fulfill(json={
            "format": "m3u",
            "stationCount": 2,
            "streamCount": 3,
            "duplicateCount": 1,
            "warnings": ["已忽略 1 条完全重复线路"],
            "sample": [{"title": "样例新闻台", "groupName": "新闻", "streamCount": 2}],
        })
    if path == "/api/admin/radio/sources" and request.method == "POST":
        sources.append({
            "id": "rsrc_new",
            "type": "radio",
            "name": body.get("name", "新来源"),
            "adapter": "m3u",
            "inputKind": body.get("inputKind", "text"),
            "enabled": True,
            "priority": body.get("priority", 100),
            "versionId": "rv_new_1",
            "versionCount": 1,
            "format": "m3u",
            "stationCount": 2,
            "streamCount": 3,
            "builtin": False,
            "canRefresh": False,
            "lastStatus": "ok",
            "lastError": None,
            "createdAt": 3,
            "updatedAt": 3,
            "versions": [],
        })
        return route.fulfill(status=201, json={"source": sources[-1]})
    if path == "/api/admin/radio/sources/rsrc_new" and request.method == "PATCH":
        for item in sources:
            if item["id"] == "rsrc_new":
                if "name" in body:
                    item["name"] = body["name"]
                if "priority" in body:
                    item["priority"] = body["priority"]
                if "enabled" in body:
                    item["enabled"] = bool(body["enabled"])
        return route.fulfill(json={"source": next(x for x in sources if x["id"] == "rsrc_new")})
    if path == "/api/admin/radio/sources/rsrc_new/content" and request.method == "POST":
        for item in sources:
            if item["id"] == "rsrc_new":
                item["versionCount"] += 1
                item["versionId"] = "rv_new_2"
                item["stationCount"] = 1
                item["streamCount"] = 1
        return route.fulfill(json={"source": next(x for x in sources if x["id"] == "rsrc_new")})
    if path == "/api/admin/radio/sources/rsrc_new" and request.method == "DELETE":
        source = next((x for x in sources if x["id"] == "rsrc_new"), None)
        sources = [x for x in sources if x["id"] != "rsrc_new"]
        return route.fulfill(json={"deleted": True, "source": source})
    if path == "/api/admin/radio/sources/rsrc_url/url" and request.method == "POST":
        for item in sources:
            if item["id"] == "rsrc_url":
                item["versionCount"] += 1
                item["versionId"] = "rv_url_3"
                item["stationCount"] = 1
                item["streamCount"] = 1
                item["canRefresh"] = True
        return route.fulfill(json={"source": next(x for x in sources if x["id"] == "rsrc_url")})
    if path == "/api/admin/source-config/export" and request.method == "GET":
        if url.query != "type=radio":
            return route.fulfill(status=400, json={"error": {"code": "invalid_scope", "message": "expected radio filter"}})
        return route.fulfill(json={
            "format": "mytv-source-config",
            "version": 1,
            "exportedAt": "2026-12-25T00:00:00.000Z",
            "items": [{
                "type": "radio",
                "name": "浏览器样例电台",
                "inputKind": "text",
                "remoteUrl": None,
                "priority": 100,
                "enabled": True,
                "format": "m3u",
                "versionSha256": "a" * 64,
                "content": "#EXTM3U\n#EXTINF:-1,样例台\nhttps://secret.example/radio.m3u8\n",
                "contentSha256": "b" * 64,
                "counts": {"stationCount": 1, "streamCount": 1},
            }],
        })
    if path == "/api/admin/source-config/preview" and request.method == "POST":
        return route.fulfill(json={
            "summary": {"total": 1, "create": 1, "update": 0, "unchanged": 0, "conflict": 0},
            "items": [{
                "index": 0,
                "type": "radio",
                "name": "浏览器样例电台",
                "inputKind": "text",
                "format": "m3u",
                "counts": {"stationCount": 1, "streamCount": 1},
                "remoteUrlIncluded": False,
                "action": "create",
                "existing": None,
                "reason": "new_source",
                "warnings": [],
            }],
        })
    if path == "/api/admin/source-config/import" and request.method == "POST":
        return route.fulfill(json={
            "summary": {"total": 1, "create": 1, "update": 0, "unchanged": 0, "conflict": 0},
            "items": [{
                "index": 0,
                "type": "radio",
                "name": "浏览器样例电台",
                "inputKind": "text",
                "format": "m3u",
                "counts": {"stationCount": 1, "streamCount": 1},
                "remoteUrlIncluded": False,
                "action": "create",
                "existing": None,
                "reason": "new_source",
                "warnings": [],
            }],
        })
    if path == "/api/admin/radio/sources/rsrc_url/refresh" and request.method == "POST":
        if fail_next_refresh:
            fail_next_refresh = False
            return route.fulfill(status=502, json={"error": {
                "code": "radio_refresh_failed",
                "message": "刷新失败：https://secret.example/sub.m3u 暂不可用",
            }})
        for item in sources:
            if item["id"] == "rsrc_url":
                item["versionCount"] += 1
                item["versionId"] = "rv_url_2"
                item["stationCount"] = 3
        return route.fulfill(json={"source": next(x for x in sources if x["id"] == "rsrc_url")})
    if path in ("/admin", "/login", "/live", "/radio", "/vod"):
        return route.fulfill(status=200, content_type="text/html", path=root / "index.html")
    if path == "/api/me":
        return route.fulfill(json={"user": {"id": "admin", "username": "admin", "role": "admin"}, "csrfToken": "fixture"})
    if path == "/api/sync":
        return route.fulfill(json={"uid": "admin", "rows": [], "cursor": 0, "more": False, "policy": None})
    if path.startswith("/api/"):
        return route.fulfill(json={})
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def check_browser(engine):
    global fail_next_refresh
    browser = engine.chromium.launch()
    context = browser.new_context(accept_downloads=True)
    page = context.new_page()
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(7000)

    page.goto("http://localhost/admin?tab=radio")
    panel = page.locator('[data-radio-admin-role="panel"]')
    panel.wait_for()
    assert "不会混入直播列表" in panel.inner_text()
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"]').count() == 1
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"] [data-radio-admin-action="refresh"]').count() == 0
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"] [data-radio-admin-action="delete"]').count() == 0
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"] [data-radio-admin-action="content"]').count() == 0
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"] [data-radio-admin-action="edit"]').count() == 1

    page.locator('[data-radio-admin-field="name"]').fill("浏览器样例电台")
    page.locator('[data-radio-admin-field="text"]').fill(
        "#EXTM3U\n#EXTINF:-1 tvg-id=\"s1\" group-title=\"新闻\",样例新闻台\nhttps://stream.example/secret-a.m3u8\n"
        "#EXTINF:-1 tvg-id=\"s1\" group-title=\"新闻\",样例新闻台\nhttps://stream.example/secret-b.m3u8\n"
    )
    page.locator('[data-radio-admin-action="preview"]').click()
    page.locator('[data-radio-admin-role="preview"]').wait_for(state="visible")
    preview_text = panel.inner_text()
    assert "M3U" in preview_text and "重复数" in preview_text and "样例新闻台" in preview_text
    assert "secret-a" not in preview_text and "stream.example" not in preview_text
    assert preview_body["inputKind"] == "text"

    page.locator('[data-radio-admin-action="create"]').click()
    page.locator('[data-radio-admin-source="rsrc_new"]').wait_for()
    assert page.locator('[data-radio-admin-field="name"]').input_value() == ""
    assert "已导入来源" in panel.inner_text()

    toggle = page.locator('[data-radio-admin-source="rsrc_new"] [data-radio-admin-action="toggle"]')
    toggle.uncheck()
    page.wait_for_timeout(150)
    assert any(method == "PATCH" and path.endswith("/rsrc_new") and body.get("enabled") is False
               for method, path, body in requests)
    assert "已停用来源" in panel.inner_text()

    page.locator('[data-radio-admin-source="rsrc_url"] [data-radio-admin-action="refresh"]').click()
    page.wait_for_timeout(150)
    assert "新版本已通过验证并生效" in panel.inner_text()
    assert page.locator('[data-radio-admin-source="rsrc_url"]').count() == 1

    fail_next_refresh = True
    page.locator('[data-radio-admin-source="rsrc_url"] [data-radio-admin-action="refresh"]').click()
    page.wait_for_timeout(150)
    text = panel.inner_text()
    assert "secret.example" not in text and "https://" not in text
    assert "刷新失败" in text
    assert page.locator('[data-radio-admin-source="rsrc_url"]').count() == 1

    page.locator('[data-radio-admin-source="rsrc_url"] [data-radio-admin-action="url"]').click()
    url_dialog = page.locator("#radio-url-dialog")
    url_dialog.wait_for(state="visible")
    url_dialog.locator('[data-radio-admin-edit-field="remoteUrl"]').fill("https://93.184.216.34/replaced.m3u")
    url_dialog.locator('[data-radio-admin-action="url-confirm"]').click()
    page.wait_for_function("document.querySelector('.radio-admin')?.innerText.includes('远程地址并生成新版本')")
    assert any(method == "POST" and path.endswith("/rsrc_url/url") and body.get("remoteUrl") == "https://93.184.216.34/replaced.m3u"
               for method, path, body in requests)
    assert "93.184.216.34" not in panel.inner_text()

    # Edit metadata, update text content with preview, then delete the non-builtin source.
    page.locator('[data-radio-admin-source="rsrc_new"] [data-radio-admin-action="edit"]').click()
    edit_dialog = page.locator("#radio-edit-dialog")
    edit_dialog.wait_for(state="visible")
    edit_dialog.locator('[data-radio-admin-edit-field="name"]').fill("浏览器改名电台")
    edit_dialog.locator('[data-radio-admin-edit-field="priority"]').fill("77")
    edit_dialog.locator('button[type="submit"]').click()
    page.wait_for_function("document.querySelector('.radio-admin')?.innerText.includes('已更新来源“浏览器改名电台”')")
    assert page.locator('[data-radio-admin-source="rsrc_new"]').inner_text().find("浏览器改名电台") >= 0
    assert any(method == "PATCH" and path.endswith("/rsrc_new") and body.get("priority") == 77
               for method, path, body in requests)

    page.locator('[data-radio-admin-source="rsrc_new"] [data-radio-admin-action="content"]').click()
    content_dialog = page.locator("#radio-content-dialog")
    content_dialog.wait_for(state="visible")
    content_dialog.locator('[data-radio-admin-edit-field="content"]').fill(
        "#EXTM3U\n#EXTINF:-1 tvg-id=\"new\",浏览器新版台\nhttps://stream.example/new-radio.m3u8\n"
    )
    content_dialog.locator('[data-radio-admin-action="content-preview"]').click()
    content_dialog.locator('[data-radio-admin-role="content-preview"]').wait_for(state="visible")
    assert "浏览器新版台" in content_dialog.inner_text()
    assert "stream.example" not in content_dialog.inner_text()
    content_dialog.locator('button[type="submit"]').click()
    page.wait_for_function("document.querySelector('.radio-admin')?.innerText.includes('保存新版本')")
    assert any(method == "POST" and path.endswith("/rsrc_new/content") and body.get("text")
               for method, path, body in requests)

    page.locator('[data-radio-admin-source="rsrc_new"] [data-radio-admin-action="delete"]').click()
    delete_dialog = page.locator("#radio-delete-dialog")
    delete_dialog.wait_for(state="visible")
    assert "浏览器改名电台" in delete_dialog.inner_text()
    delete_dialog.locator('[data-radio-admin-action="delete-confirm"]').click()
    page.wait_for_function("!document.querySelector('[data-radio-admin-source=\"rsrc_new\"]')")
    page.wait_for_function("document.querySelector('.radio-admin')?.innerText.includes('已删除来源')")
    assert any(method == "DELETE" and path.endswith("/rsrc_new") for method, path, body in requests)

    # Radio-scoped A/B sync is mounted directly inside the radio admin tab.
    sync_card = page.locator('[data-radio-admin-role="source-sync"] [data-testid="source-config-sync"]')
    sync_card.wait_for()
    assert sync_card.get_attribute("data-source-sync-scope") == "radio"
    assert "电台 A/B 配置同步" in sync_card.inner_text()
    radio_pack = {
        "format": "mytv-source-config",
        "version": 1,
        "exportedAt": "2026-12-25T00:00:00.000Z",
        "items": [{
            "type": "radio",
            "name": "浏览器样例电台",
            "inputKind": "text",
            "remoteUrl": None,
            "priority": 100,
            "enabled": True,
            "format": "m3u",
            "versionSha256": "a" * 64,
            "content": "#EXTM3U\n#EXTINF:-1,样例台\nhttps://secret.example/radio.m3u8\n",
            "contentSha256": "b" * 64,
            "counts": {"stationCount": 1, "streamCount": 1},
        }],
    }
    page.locator("#source-config-sync-text").fill(json.dumps(radio_pack, ensure_ascii=False))
    sync_card.locator('[data-source-sync-action="preview"]').click()
    sync_card.locator('[data-source-sync-preview="true"]').wait_for(state="visible")
    assert "新建" in sync_card.inner_text() and "浏览器样例电台" in sync_card.inner_text()
    assert "secret.example" not in sync_card.inner_text()
    page.locator("#source-config-sync-confirm").check()
    sync_card.locator('[data-source-sync-action="import"]').click()
    page.wait_for_function("document.querySelector('.radio-admin')?.innerText.includes('电台配置包已导入')")
    assert any(method == "POST" and path.endswith("/import") and body.get("confirm") is True
               for method, path, query, body in config_requests)
    with page.expect_download() as download_info:
        sync_card.locator('[data-source-sync-action="export"]').click()
    download = download_info.value
    assert download.suggested_filename.startswith("mytv-radio-config-")
    assert any(method == "GET" and path.endswith("/export") and query == "type=radio"
               for method, path, query, body in config_requests)
    print("PASS radio admin A/B sync: radio-scoped export, preview, confirm import and redaction")

    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert not errors, errors
    browser.close()
    print("PASS admin radio tab: list, builtin protections, preview redaction, import, toggle, edit, content update, delete, refresh, A/B sync, mobile")


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
