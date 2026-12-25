"""Local Chromium check for the 0.14.1 radio-source admin view."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
errors = []
requests = []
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
    if path == "/api/admin/radio/sources" and request.method == "GET":
        return route.fulfill(json={"sources": sources})
    if path == "/api/admin/radio/preview" and request.method == "POST":
        preview_body = body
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
                item["enabled"] = bool(body.get("enabled"))
        return route.fulfill(json={"source": next(x for x in sources if x["id"] == "rsrc_new")})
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
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(7000)

    page.goto("http://localhost/admin?tab=radio")
    panel = page.locator('[data-radio-admin-role="panel"]')
    panel.wait_for()
    assert "不会混入直播列表" in panel.inner_text()
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"]').count() == 1
    assert page.locator('[data-radio-admin-source="builtin:radio-browser:0.14.0"] [data-radio-admin-action="refresh"]').count() == 0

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

    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert not errors, errors
    browser.close()
    print("PASS admin radio tab: list, builtin non-refresh, preview redaction, import, toggle, refresh success/failure, mobile")


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
