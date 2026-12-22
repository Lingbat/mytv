"""Run with Python Playwright + Chromium. All requests intercepted locally."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
plugin = dict(id="12345678-1234-4234-8234-123456789abc", name="测试插件",
              version="1.0", pluginId="mytv.sample", enabled=True)
fixtures = {
    "/api/hpp/"+plugin["id"]+"/play": dict(url="/p/demo.m3u8", leaseId="fixture", kind="hls"),
    "/api/me": dict(user=dict(id="local", username="local"), csrfToken="fixture"),
    "/api/privacy": dict(pinSet=True, unlocked=False),
    "/api/vod/sources": dict(sources=[dict(id="iq", name="普通测试", builtin=True)]),
    "/api/hpp": dict(plugins=[plugin]),
    "/api/hpp/"+plugin["id"]: dict(code=(root/"examples/mytv-demo.js").read_text())
}


def intercept(route):
    url = urlsplit(route.request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/privacy" and route.request.method == "POST":
        action = route.request.post_data_json.get("action")
        return route.fulfill(json=dict(pinSet=True, unlocked=action=="unlock", remainingMs=900000))
    if path.startswith("/api/"):
        return route.fulfill(json=fixtures.get(path, {}))
    if path.startswith("/p/demo"):
        path = "/examples/" + Path(path).name
    file = (root / ("index.html" if path == "/vod" else path.lstrip("/"))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


with sync_playwright() as engine:
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: print("JS error", error))
    page.set_default_timeout(4500)
    page.goto("http://localhost/vod")
    try:
        picker = page.locator(".vod-source-picker button.vod-picker-select")
        switch = page.locator(".vprivacy-entry")
        assert switch.evaluate("el=>el.parentElement.nextElementSibling.textContent") == "收藏"
        switch.click()
        page.locator("dialog input[type=password]").wait_for()
        page.keyboard.press("Escape")
        assert page.locator("dialog").is_hidden()
        assert switch.evaluate("el=>document.activeElement===el")
        picker.focus()
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Escape")
        assert page.locator(".source-menu").is_hidden()
        picker.click()
        item = page.get_by_role("button", name="测试插件", exact=True)
        item.hover()
        page.get_by_text("HPP 1 · 普通", exact=False).wait_for()
        item.click()
        page.locator(".vsearch input").fill("测试")
        page.locator(".vsearch button").click()
        page.get_by_text("查看详情", exact=True).first.click()
        page.get_by_text("四秒测试片段", exact=False).first.click()
        page.get_by_text("选择媒体流 · ", exact=False).first.click()
        page.wait_for_function("""() => {
          const video=document.querySelector('#hpp-vod-player video');
          return video && video.videoWidth === 320 && video.currentTime > 2.5;
        }""", timeout=10000)
        print("PASS decoded 320px video across segment boundary")
        picker.click()
        page.get_by_role("button", name="普通测试", exact=True).click()
        assert page.locator("#hpp-vod-panel").is_hidden()
        assert page.locator(".vsearch input").input_value() == ""
        page.set_viewport_size({"width": 390, "height": 844})
        picker.click()
        item.click()
        switch = page.locator(".vprivacy-entry")
        switch.click()
        pin = page.locator('dialog input[type=password]')
        pin.fill("123456")
        page.get_by_role("button", name="解锁", exact=True).click()
        page.locator(".vprivate:visible").wait_for()
        assert page.locator("#hpp-vod-panel").is_hidden()
        switch.click()
        picker.wait_for()
        assert "全部片源" in picker.inner_text()
        assert page.locator(".vbody").is_visible()
        print("PASS mobile PIN unlock, plugin isolation and relock")
        print("PASS picker → Worker search → detail → episodes → ordinary source")
    except Exception:
        print(page.locator("body").inner_text()[:650])
        raise
    finally:
        browser.close()
