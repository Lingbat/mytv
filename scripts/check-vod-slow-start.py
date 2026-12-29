"""Exercise actual VOD playback with a delayed playlist, segment and pending log."""
from pathlib import Path
from runpy import run_path
from time import monotonic, sleep
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright

fixture = run_path(str(Path(__file__).with_name("check-vod-browser.py")))
pending = []
events = []


def intercept(route):
    url = urlsplit(route.request.url)
    if url.hostname != "localhost":
        return route.abort()
    path = url.path
    if path == "/api/vod" and "id" not in parse_qs(url.query):
        return route.fulfill(json=dict(list=[dict(id="iq-1",name="普通影片1-1",year="2025",type="电影",source="iq",options=[dict(id="iq-1",source="普通测试")])],categories=[],more=False))
    if path == "/api/vod" and "id" in parse_qs(url.query):
        return route.fulfill(json=dict(id=parse_qs(url.query)["id"][0], name="普通影片1-1", year="2025", type="电影", source="iq", desc="本地样片",
                                       episodes=[f"第{i}集" for i in range(1, 21)]))
    if path == "/api/play/started":
        events.append("log")
        pending.append(route)
        return
    if path == "/api/play/stop":
        events.append("stop")
    if path in ("/p/demo.m3u8", "/p/demo0.ts"):
        events.append(path)
        sleep(6.6)
    return fixture["intercept"](route)


if __name__ == "__main__":
    with sync_playwright() as engine:
        browser = engine.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        page = browser.new_page(service_workers="block")
        page.route("**/*", intercept)
        page.set_default_timeout(6000)
        try:
            page.goto("http://localhost/vod")
            page.locator(".vcard").first.click()
            start = monotonic()
            page.get_by_text("第20集", exact=True).first.click()
            page.wait_for_function("Array.from(document.querySelectorAll('video')).some(v=>v.videoWidth && v.currentTime>0.5)", timeout=25000)
            elapsed = monotonic() - start
            assert elapsed > 12 and events[:3] == ["/p/demo.m3u8", "/p/demo0.ts", "log"], events
            assert "stop" not in events and len(pending) == 1, events
            page.set_viewport_size(dict(width=390,height=844))
            skip_labels = page.locator('.vstage .vactions label')
            assert skip_labels.count() >= 2
            for index in range(skip_labels.count()):
                assert skip_labels.nth(index).evaluate("el => { const s=getComputedStyle(el); return (s.display==='inline-flex' || s.display==='flex') && s.whiteSpace==='nowrap' && s.alignItems==='center'; }")
            pending[0].fulfill(json={"ok": True})
            print("PASS ordinary HLS, playback advances with log pending", round(elapsed, 2), events)
        except Exception:
            print(events, page.locator("body").inner_text()[-450:])
            raise
        finally:
            browser.close()
