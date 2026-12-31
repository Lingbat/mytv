"""Offline Chromium regression for fixed subscription presets and CMS import."""

import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
STATIC_ROOT = ROOT / "dist" / "pages"
PRESET_SUBSCRIPTION_ID = "sub_preset_fantaiying"

PRESETS = [
    {"key": "fantaiying", "group": "饭太硬", "name": "饭太硬", "description": "本地模拟固定入口甲"},
    {"key": "laoliubei", "group": "老刘备", "name": "老刘备", "description": "本地模拟固定入口乙"},
    {"key": "xiaohezi-multi", "group": "小盒子", "name": "小盒子 · 多仓", "description": "本地模拟多仓入口"},
    {"key": "xiaohezi-4k", "group": "小盒子", "name": "小盒子 · 4K", "description": "本地模拟 4K 入口"},
    {"key": "xiaohezi-single", "group": "小盒子", "name": "小盒子 · 单仓", "description": "本地模拟单仓入口"},
    {"key": "xiaoma", "group": "小马", "name": "小马", "description": "本地模拟固定入口丙"},
    {"key": "feimao", "group": "肥猫", "name": "肥猫", "description": "本地模拟固定入口丁"},
]


class StaticHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path in ("/admin", "/admin/", "/login", "/live", "/vod"):
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, format, *args):
        return


def post_json(request):
    if not request.post_data:
        return None
    try:
        return request.post_data_json
    except Exception:
        return None


def make_subscription(version=1, count=1):
    return {
        "id": PRESET_SUBSCRIPTION_ID,
        "name": "饭太硬",
        "version": version,
        "count": count,
        "format": "tvbox",
        "remote": True,
        "updatedAt": 1760000000000 + version,
    }


def make_detail(version=1):
    entries = [{
        "kind": "cms",
        "name": "测试 CMS 条目" if version == 1 else "刷新后的 CMS 条目",
        "url": "https://cms.example/api.php/provide/vod/",
        "reason": "固定入口本地模拟解析，仅用于离线回归",
    }]
    versions = [
        {"version": current, "createdAt": 1760000000000 + current}
        for current in range(version, 0, -1)
    ]
    return {
        "name": "饭太硬",
        "version": version,
        "expectedVersion": version,
        "versions": versions,
        "inspection": {
            "format": "tvbox",
            "name": "饭太硬",
            "preset": {
                "key": "fantaiying",
                "group": "饭太硬",
                "name": "饭太硬",
                "parser": "tvbox",
            },
            "entries": entries,
            "warnings": [],
            "rawUrl": "",
            "singlePlugin": False,
        },
    }


def check_browser():
    if not (STATIC_ROOT / "index.html").is_file():
        raise RuntimeError("dist/pages 构建不存在，请先准备现有构建")

    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(StaticHandler, directory=str(STATIC_ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    origin = f"http://127.0.0.1:{port}"

    state = {
        "subscriptions": [],
        "detail_version": 1,
        "refresh_called": False,
        "fail_next_import": False,
        "api_calls": [],
        "external_requests": [],
    }
    errors = []

    def record_call(route, path):
        request = route.request
        state["api_calls"].append({
            "method": request.method,
            "path": path,
            "body": post_json(request) if request.post_data else None,
            "csrf": request.headers.get("x-csrf-token", ""),
        })

    def intercept(route):
        request = route.request
        parsed = urlsplit(request.url)
        same_origin = parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == port
        if not same_origin:
            state["external_requests"].append({
                "method": request.method,
                "host": parsed.hostname or "",
                "path": parsed.path,
            })
            return route.abort()

        path = parsed.path
        if not path.startswith("/api/"):
            return route.continue_()

        if path == "/api/me":
            return route.fulfill(json={
                "user": {"id": "admin", "username": "admin", "role": "admin"},
                "csrfToken": "fixture",
            })
        if path == "/api/sync":
            return route.fulfill(json={
                "uid": "admin", "rows": [], "cursor": 0, "more": False, "policy": None,
            })
        if path == "/api/admin/subscriptions":
            record_call(route, path)
            if request.method == "GET":
                return route.fulfill(json={
                    "subscriptions": state["subscriptions"],
                    "presets": PRESETS,
                })
            if request.method == "POST":
                body = post_json(request) or {}
                if body.get("inputKind") != "preset":
                    return route.fulfill(status=400, json={
                        "error": {"code": "invalid_fixture", "message": "仅模拟固定入口接入"},
                    })
                subscription = make_subscription()
                state["subscriptions"] = [subscription]
                state["detail_version"] = 1
                state["refresh_called"] = False
                return route.fulfill(status=201, json={"subscription": subscription})
        if path == f"/api/admin/subscriptions/{PRESET_SUBSCRIPTION_ID}" and request.method == "GET":
            record_call(route, path)
            return route.fulfill(json=make_detail(state["detail_version"]))
        if path == f"/api/admin/subscriptions/{PRESET_SUBSCRIPTION_ID}/refresh" and request.method == "POST":
            record_call(route, path)
            body = post_json(request) or {}
            expected = body.get("expectedVersion")
            current_version = state["detail_version"]
            if expected != current_version:
                return route.fulfill(status=409, json={
                    "error": {"code": "version_conflict", "message": "本地模拟版本冲突"},
                })
            next_version = current_version + 1
            subscription = make_subscription(version=next_version, count=2)
            state["subscriptions"] = [subscription]
            state["detail_version"] = next_version
            state["refresh_called"] = True
            return route.fulfill(json={"subscription": subscription})
        if path == "/api/admin/vod-sources/import" and request.method == "POST":
            record_call(route, path)
            if state["fail_next_import"]:
                state["fail_next_import"] = False
                return route.fulfill(status=409, json={
                    "error": {"code": "vod_source_exists", "message": "来源已存在（本地模拟）"},
                })
            body = post_json(request) or {}
            media_hosts = body.get("mediaHosts")
            if not isinstance(media_hosts, list):
                media_hosts = [body.get("mediaHost", "")] if body.get("mediaHost") else []
            return route.fulfill(status=201, json={
                "source": {
                    "id": "vod_local_1",
                    "name": body.get("name", "未命名点播源"),
                    "mediaHost": media_hosts[0] if media_hosts else "",
                    "mediaHosts": media_hosts,
                    "rating": "general",
                    "enabled": True,
                    "privateEnabled": False,
                    "playbackMode": "strict-direct",
                },
            })
        if path in ("/api/admin/sources", "/api/admin/vod-sources", "/api/vod/sources"):
            return route.fulfill(json={"sources": []})
        if path == "/api/admin/sources/contributions":
            return route.fulfill(json={"summary": {}, "sources": []})
        if path == "/api/admin/hpp":
            return route.fulfill(json={"plugins": []})
        if path.startswith("/api/"):
            return route.fulfill(json={})
        return route.abort()

    try:
        with sync_playwright() as engine:
            browser = engine.chromium.launch()
            context = browser.new_context(service_workers="block", viewport={"width": 1280, "height": 900})
            page = context.new_page()
            page.route("**/*", intercept)
            page.on("pageerror", lambda error: errors.append(error.stack or str(error)))
            page.set_default_timeout(12000)

            page.goto(origin + "/admin?tab=sources", wait_until="domcontentloaded")
            card = page.locator('[data-testid="subscription-panel"]')
            card.wait_for(state="visible")
            preset_section = card.locator("#subscription-presets")
            preset_section.wait_for(state="visible")

            preset_buttons = preset_section.locator("button.subscription-preset-button")
            assert preset_buttons.count() >= 7, preset_buttons.count()
            names = [name.strip() for name in preset_buttons.all_inner_texts()]
            for required in ("饭太硬", "老刘备", "小盒子", "小马", "肥猫"):
                assert any(required in name for name in names), (required, names)
            print("PASS 固定入口至少 7 个，覆盖饭太硬/老刘备/小盒子/小马/肥猫")

            preset_section.locator('button[data-preset-key="fantaiying"]').click()
            detail = card.locator(
                f'[data-subscription-id="{PRESET_SUBSCRIPTION_ID}"] '
                f'[data-detail-for="{PRESET_SUBSCRIPTION_ID}"]'
            )
            detail.wait_for(state="visible")
            detail_text = detail.inner_text()
            assert "固定入口 · 饭太硬" in detail_text
            assert "快照 v1" in detail_text
            assert "测试 CMS 条目" in detail_text
            assert page.locator("#subscription-feedback").is_visible()
            assert "已接入固定入口" in page.locator("#subscription-feedback").inner_text()

            preset_posts = [
                call for call in state["api_calls"]
                if call["method"] == "POST" and call["path"] == "/api/admin/subscriptions"
            ]
            assert len(preset_posts) == 1, preset_posts
            assert preset_posts[0]["body"] == {
                "name": "饭太硬",
                "inputKind": "preset",
                "presetKey": "fantaiying",
                "idempotencyKey": "preset:fantaiying",
            }, preset_posts[0]["body"]
            assert preset_posts[0]["csrf"] == "fixture"
            detail_gets = [
                call for call in state["api_calls"]
                if call["method"] == "GET"
                and call["path"] == f"/api/admin/subscriptions/{PRESET_SUBSCRIPTION_ID}"
            ]
            assert len(detail_gets) >= 1, detail_gets
            print("PASS 点击固定入口提交精确 preset body，并由真实 UI 展开 CMS 快照")

            article = card.locator(f'[data-subscription-id="{PRESET_SUBSCRIPTION_ID}"]')
            host_input = detail.locator(
                'input[data-import-media-host="true"][data-entry-index="0"]'
            )
            import_button = detail.locator(
                'button[data-import-vod-source="true"][data-entry-index="0"]'
            )
            assert host_input.is_visible() and import_button.is_visible()

            host_input.fill("")
            import_button.click()
            error = card.locator("#subscription-error")
            error.wait_for(state="visible")
            assert "导入点播源失败：请填写媒体主机" in error.inner_text()
            import_calls = [
                call for call in state["api_calls"]
                if call["method"] == "POST" and call["path"] == "/api/admin/vod-sources/import"
            ]
            assert len(import_calls) == 0, import_calls
            print("PASS 空媒体主机被前端阻止且未发出导入请求")

            host_input.fill("cdn.example, cdn2.example")
            import_button.click()
            feedback = card.locator("#subscription-feedback")
            page.wait_for_function(
                "document.querySelector('#subscription-feedback')?.textContent.includes('已导入点播源')"
            )
            assert feedback.is_visible()
            feedback_text = feedback.inner_text()
            assert "测试 CMS 条目" in feedback_text and "浏览器直连" in feedback_text
            assert "刷新" in feedback_text and "白名单" in feedback_text
            assert import_button.is_enabled() and import_button.inner_text() == "导入为点播源"
            import_calls = [
                call for call in state["api_calls"]
                if call["method"] == "POST" and call["path"] == "/api/admin/vod-sources/import"
            ]
            assert len(import_calls) == 1, import_calls
            assert import_calls[0]["body"] == {
                "subscriptionId": PRESET_SUBSCRIPTION_ID,
                "entryIndex": 0,
                "mediaHosts": ["cdn.example", "cdn2.example"],
                "name": "测试 CMS 条目",
            }, import_calls[0]["body"]
            assert import_calls[0]["csrf"] == "fixture"
            print("PASS CMS 导入提交两个媒体主机的精确 body，并展示刷新白名单提示")

            state["fail_next_import"] = True
            host_input.fill("cdn.example")
            import_button.click()
            error.wait_for(state="visible")
            assert "导入点播源失败：来源已存在（本地模拟）" in error.inner_text()
            assert not feedback.is_visible()
            assert import_button.is_enabled() and import_button.inner_text() == "导入为点播源"
            assert page.locator(f'[data-subscription-id="{PRESET_SUBSCRIPTION_ID}"]').count() == 1
            assert detail.is_visible()
            print("PASS 导入接口报错时 UI 展示失败，表单恢复且列表未崩溃")

            refresh_button = article.get_by_role("button", name="手动刷新", exact=True)
            assert refresh_button.is_enabled()
            refresh_button.click()
            page.wait_for_function(
                "document.querySelector('#subscription-feedback')?.textContent.includes('已手动刷新')"
            )
            assert "v2" in feedback.inner_text()
            refreshed_detail = article.locator(f'[data-detail-for="{PRESET_SUBSCRIPTION_ID}"]')
            refreshed_detail.wait_for(state="visible")
            refreshed_text = refreshed_detail.inner_text()
            assert "快照 v2" in refreshed_text
            assert "刷新后的 CMS 条目" in refreshed_text
            refresh_calls = [
                call for call in state["api_calls"]
                if call["method"] == "POST"
                and call["path"] == f"/api/admin/subscriptions/{PRESET_SUBSCRIPTION_ID}/refresh"
            ]
            assert len(refresh_calls) == 1, refresh_calls
            assert refresh_calls[0]["body"] == {"expectedVersion": 1}, refresh_calls[0]["body"]
            assert refresh_calls[0]["csrf"] == "fixture"
            detail_gets = [
                call for call in state["api_calls"]
                if call["method"] == "GET"
                and call["path"] == f"/api/admin/subscriptions/{PRESET_SUBSCRIPTION_ID}"
            ]
            assert len(detail_gets) >= 2, detail_gets
            print("PASS 手动刷新提交 expectedVersion，并重新展开 v2 快照")

            assert not errors, errors
            assert not state["external_requests"], state["external_requests"]
            print("PASS 全程离线，未尝试访问任何外部 URL")
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    check_browser()
