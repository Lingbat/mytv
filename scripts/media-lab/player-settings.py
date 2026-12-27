"""Exercise the real video controls without accessing any live site."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

assets = Path(__file__).resolve().parents[2] / "public/assets"


def serve(route):
    url = route.request.url
    if url == "https://fixture.invalid/":
        route.fulfill(body="<video controls></video>", content_type="text/html")
    elif url in ("https://fixture.invalid/" + name for name in ("player.js", "hls-policy.js", "prefetch.js")):
        route.fulfill(path=assets / url.split("/")[-1], content_type="text/javascript")
    else:
        route.abort()


with sync_playwright() as engine:
    browser = engine.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    page = browser.new_page(viewport={"width": 390, "height": 820})
    page.route("**/*", serve)
    for live in [False, True]:
        page.goto("https://fixture.invalid/")
        page.evaluate("""async live => {
            window.dispose = (await import('/player.js')).enhancePlayer(document.querySelector('video'), {live});
        }""", live)
        page.get_by_text("播放设置", exact=True).click()
        sel = page.get_by_label("视频预加载", exact=True)
        assert sel.input_value() == ("smooth" if live else "balanced")
        for mode in ["save-data", "balanced", "smooth"]:
            sel.select_option(mode)
            assert page.evaluate("async ()=> (await import('/hls-policy.js')).videoPreloadMode()") == mode
            enabled = page.evaluate("""async live =>
                (await import('/prefetch.js')).nextEpisodePrefetchPolicy({live,connection:{}}).enabled
            """, live)
            assert enabled == (not live and mode != "save-data")
        page.evaluate("() => { Storage.prototype.setItem = () => {throw new Error('storage disabled')}}")
        sel.select_option("save-data")
        assert sel.input_value() == "smooth"
        assert page.get_by_text("未能保存预加载设置", exact=False).is_visible()
        page.evaluate("dispose()")
    browser.close()
    print("PASS video preload preferences and storage failure fallback")
