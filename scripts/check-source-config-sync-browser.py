"""Local Chromium regression for the A/B portable source-config sync card.

All requests are intercepted. The sample package contains obviously fake
upstream URLs/content to assert that preview/import DOM never echoes them.
"""
import json
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
errors = []
requests = []

pack = {
    "format": "mytv-source-config",
    "version": 1,
    "exportedAt": "2026-12-25T00:00:00.000Z",
    "items": [{
        "type": "live",
        "name": "测试直播源",
        "inputKind": "text",
        "remoteUrl": None,
        "priority": 120,
        "enabled": True,
        "format": "m3u",
        "versionSha256": "a" * 64,
        "content": "#EXTM3U\n#EXTVLCOPT:http-user-agent=secret-agent\n#EXTINF:-1,测试频道\nhttps://secret.example/private.m3u8\n",
        "contentSha256": "b" * 64,
        "counts": {"channelCount": 1, "urlCount": 1},
    }],
}

preview_ok = {
    "summary": {"total": 1, "create": 1, "update": 0, "unchanged": 0, "conflict": 0},
    "items": [{
        "index": 0,
        "type": "live",
        "name": "测试直播源",
        "inputKind": "text",
        "format": "m3u",
        "counts": {
            "channelCount": 1,
            "urlCount": 1,
            "newChannelCount": 1,
            "newUniqueUrlCount": 1,
            "resourceDuplicateRate": 0,
        },
        "remoteUrlIncluded": False,
        "action": "create",
        "existing": None,
        "reason": "new_source",
        "warnings": [],
    }],
}

preview_conflict = {
    "summary": {"total": 1, "create": 0, "update": 0, "unchanged": 0, "conflict": 1},
    "items": [{
        "index": 0,
        "type": "live",
        "name": "测试直播源",
        "inputKind": "text",
        "format": "m3u",
        "counts": {"channelCount": 1, "urlCount": 1},
        "remoteUrlIncluded": True,
        "action": "conflict",
        "existing": None,
        "reason": "existing_name_ambiguous",
        "warnings": ["上游 https://secret.example/warning 不可用"],
    }],
}


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    body = request.post_data_json if request.post_data else None
    if path.startswith("/api/admin/source-config"):
        requests.append({
            "method": request.method,
            "path": path,
            "body": body,
            "csrf": request.headers.get("x-csrf-token", ""),
        })
    if path == "/api/me":
        return route.fulfill(json={
            "user": {"id": "admin", "username": "admin", "role": "admin"},
            "csrfToken": "fixture",
        })
    if path == "/api/sync":
        return route.fulfill(json={"uid": "admin", "rows": [], "cursor": 0, "more": False, "policy": None})
    if path == "/api/admin/source-config/export" and request.method == "GET":
        return route.fulfill(json=pack)
    if path == "/api/admin/source-config/preview" and request.method == "POST":
        assert body and set(body.keys()) == {"package"}, body
        if body["package"]["items"][0]["name"] == "冲突源":
            return route.fulfill(json=preview_conflict)
        return route.fulfill(json=preview_ok)
    if path == "/api/admin/source-config/import" and request.method == "POST":
        assert body and body.get("confirm") is True and "package" in body, body
        return route.fulfill(json=preview_ok)
    if path in ("/api/admin/sources", "/api/admin/radio/sources", "/api/admin/vod/sources", "/api/vod/sources"):
        return route.fulfill(json={"sources": []})
    if path == "/admin":
        return route.fulfill(status=200, content_type="text/html", path=root / "index.html")
    if path.startswith("/api/"):
        return route.fulfill(json={})
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    return route.abort()


def check_browser(engine):
    browser = engine.chromium.launch()
    context = browser.new_context(accept_downloads=True)
    page = context.new_page()
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(10000)

    page.goto("http://localhost/admin?tab=sources")
    card = page.locator('[data-testid="source-config-sync"]')
    card.wait_for()
    assert "不包含用户、收藏、历史、缓存、凭据或错误日志" in card.inner_text()

    with page.expect_download() as download_info:
        card.locator('[data-source-sync-action="export"]').click()
    download = download_info.value
    assert download.suggested_filename.startswith("mytv-source-config-")
    exported = Path(download.path()).read_text(encoding="utf-8")
    assert "secret.example/private.m3u8" in exported
    assert "secret-agent" in exported
    export_text = card.inner_text()
    assert "已导出 1 个来源" in export_text
    assert "secret.example" not in export_text and "secret-agent" not in export_text
    assert any(item["method"] == "GET" and item["path"].endswith("/export") for item in requests)
    print("PASS export downloads the explicitly authorized package and keeps sensitive fields out of the UI")

    text = card.locator("#source-config-sync-text")
    text.fill(json.dumps(pack, ensure_ascii=False))
    card.locator('[data-source-sync-action="preview"]').click()
    page.locator('[data-source-sync-preview="true"]').wait_for(state="visible")
    preview_text = card.inner_text()
    assert "新建" in preview_text and "1" in preview_text
    assert "测试直播源" in preview_text and "目标环境不存在该来源" in preview_text
    assert "secret.example" not in preview_text and "secret-agent" not in preview_text
    assert "https://" not in preview_text
    preview_request = next(item for item in requests if item["path"].endswith("/preview"))
    assert preview_request["csrf"] == "fixture"
    assert preview_request["body"] == {"package": pack}

    confirm = card.locator("#source-config-sync-confirm")
    import_button = card.locator('[data-source-sync-action="import"]')
    assert import_button.is_disabled()
    confirm.check()
    assert import_button.is_enabled()
    import_button.click()
    page.wait_for_function("document.querySelector('.source-sync-feedback')?.textContent.includes('配置包已导入')")
    import_request = next(item for item in requests if item["path"].endswith("/import"))
    assert import_request["csrf"] == "fixture"
    assert import_request["body"] == {"package": pack, "confirm": True}
    final_text = card.inner_text()
    assert "secret.example" not in final_text and "secret-agent" not in final_text
    print("PASS preview requires explicit confirmation, posts CSRF, imports the same package and redacts output")

    conflict_pack = json.loads(json.dumps(pack))
    conflict_pack["items"][0]["name"] = "冲突源"
    text.fill(json.dumps(conflict_pack, ensure_ascii=False))
    card.locator('[data-source-sync-action="preview"]').click()
    page.wait_for_function("document.querySelector('.source-sync-feedback')?.textContent.includes('冲突')")
    conflict_text = card.inner_text()
    assert "冲突" in conflict_text and "目标环境存在多个同名来源" in conflict_text
    assert card.locator("#source-config-sync-confirm").is_disabled()
    assert card.locator('[data-source-sync-action="import"]').is_disabled()
    assert "secret.example" not in conflict_text and "secret.example/warning" not in conflict_text
    print("PASS conflict preview disables import and redacts warning URLs")

    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert not errors, errors
    browser.close()
    print("PASS sync card mobile layout has no horizontal overflow")


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
