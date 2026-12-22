"""Run with Python Playwright + Chromium. All requests intercepted locally."""
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
plugin = dict(id="12345678-1234-4234-8234-123456789abc", name="测试插件",
              version="1.0", pluginId="mytv.sample", enabled=True)
films = dict(id="12345678-1234-4234-8234-123456789abd", name="Blender 开放电影",
             version="1.0.1", pluginId="open-films", enabled=True, mediaHost="video.blender.org")
grants = []
errors = []
fixtures = {
    "/api/epg": dict(programmes=[]),
    "/api/live/sources": dict(sources=[dict(id="src",name="测试直播")]),
    "/api/live/catalog": dict(source=dict(id="src", name="测试直播"),groups=[dict(name="频道",count=1)],
                              channels=[dict(id="test-tv",title="验证频道",name="验证频道",group="频道",lineCount=1)]),
    "/api/hpp/"+films["id"]: dict(code=(root/"plugins/open-films.js").read_text()),
    "/api/hpp/"+plugin["id"]+"/play": dict(url="/p/demo.m3u8", leaseId="fixture", kind="hls"),
    "/api/me": dict(user=dict(id="local", username="local"), csrfToken="fixture"),
    "/api/privacy": dict(pinSet=True, unlocked=False),
    "/api/vod/sources": dict(sources=[dict(id="iq", name="普通测试", builtin=True)]),
    "/api/hpp": dict(plugins=[plugin, films]),
    "/api/hpp/"+plugin["id"]: dict(code=(root/"examples/mytv-demo.js").read_text())
}


def intercept(route):
    url = urlsplit(route.request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/play" or (path.startswith("/api/hpp/") and path.endswith("/play")):
        grants.append(path)
        return route.fulfill(json=dict(url="/p/demo.m3u8?ticket="+str(len(grants)),
                                       leaseId="local-"+str(len(grants)),kind="hls",lineIndex=0,lineCount=1))
    if path == "/api/vod":
        n = int(parse_qs(url.query).get("page", ["1"])[0])
        items = [dict(id=f"iq-{i}",name=f"普通影片{n}-{i}",year=y,type="电影",
                      options=[dict(id=f"iq-{i}", source="普通测试")]) for i,y in enumerate(["2025","2026"],1)]
        return route.fulfill(json=dict(list=items,categories=[dict(id="1",name="剧情")],more=n<3))
    if path == "/api/privacy" and route.request.method == "POST":
        action = route.request.post_data_json.get("action")
        return route.fulfill(json=dict(pinSet=True, unlocked=action=="unlock", remainingMs=900000))
    if path.startswith("/api/"):
        return route.fulfill(json=fixtures.get(path, {}))
    if path.startswith("/p/demo"):
        path = "/examples/" + Path(path).name
    file = (root / ("index.html" if path in ("/vod", "/live") else path.lstrip("/"))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def check_browser(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block",has_touch=True)
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(4500)
    def check_safe():
        snapshot = page.evaluate("JSON.stringify([history.state, location.href])")
        assert all(x not in snapshot for x in ["123456", "ticket=", "demo.m3u8", "Bunny", "测试插件", "video.blender.org"]), snapshot

    def check_live():
        page.goto("http://localhost/live")
        page.locator('[data-action=play-channel]').first.click()
        page.wait_for_function("document.querySelector('#video-player').videoWidth===320")
        check_safe()
        count = len(grants)
        page.go_back()
        page.wait_for_function("document.querySelector('#video-player')?.videoWidth===0")
        assert page.url.endswith("/live")
        page.go_forward()
        page.wait_for_function("document.querySelector('#video-player')?.videoWidth===320")
        assert len(grants)>count
        check_safe()
        count=len(grants)
        page.evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))")
        page.wait_for_function("document.querySelector('#video-player')?.videoWidth===320")
        page.wait_for_timeout(400)
        assert len(grants)==count+1, grants
        page.reload()
        page.locator('[data-action=play-channel]').first.wait_for()
        assert page.locator('#video-player').evaluate('v=>v.videoWidth')==0
        print("PASS simulated BFCache re-grant and clean reload")
        print("PASS live channel → back → forward, fresh grant")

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
        page.get_by_role("button", name="普通测试", exact=True).click()
        page.locator('select[aria-label="全部年份"]').select_option("2025")
        page.locator(".vpager button").last.click()
        page.get_by_text("普通影片2-1",exact=True).first.wait_for()
        picker.click()
        page.get_by_role("button", name="Blender 开放电影", exact=True).click()
        page.wait_for_function("document.querySelectorAll('.hpp-result-item').length===4")
        assert not page.get_by_text("正在加载插件首页…",exact=True).is_visible()
        poster=page.locator(".hpp-results .vposter").first
        poster.click()
        page.locator(".hpp-detail:visible").wait_for()
        assert page.locator(".hpp-results").is_hidden()
        page.locator('[data-hpp-action="detail-back"]').click()
        poster.wait_for()
        page.go_back()
        page.get_by_text("普通影片2-1",exact=True).first.wait_for()
        assert page.locator('select[aria-label="全部年份"]').input_value()=="2025"
        page.go_forward()
        page.wait_for_function("document.querySelectorAll('.hpp-result-item').length===4")
        page.locator(".vsearch input").fill("Bunny")
        page.locator(".vsearch button").click()
        page.wait_for_function("document.querySelectorAll('.hpp-result-item').length===1")
        page.locator(".vsearch input").fill("")
        page.wait_for_function("document.querySelectorAll('.hpp-result-item').length===4")
        page.go_back()
        page.wait_for_function("document.querySelectorAll('.hpp-result-item').length===1")
        check_safe()
        picker.click()
        item = page.get_by_role("button", name="测试插件", exact=True)
        item.hover()
        page.locator(".source-info-popover").wait_for()
        item.click()
        page.go_back()
        page.wait_for_function("document.querySelector('.vsearch input').value==='Bunny'")
        page.go_forward()
        page.wait_for_function("document.querySelector('button.vod-picker-select').textContent.includes('测试插件')")
        page.locator(".vsearch input").fill("测试")
        page.locator(".vsearch button").click()
        card=page.locator(".hpp-results .vcard").first
        assert card.locator("button").count()==0
        assert page.get_by_text("查看详情",exact=True).count()==0
        card.locator("strong").click()
        page.locator('[data-hpp-action="favorite"]').click()
        assert page.locator('[data-hpp-action="favorite"]').get_attribute("aria-pressed")=="true"
        page.locator('[data-hpp-action="follow"]').click()
        assert page.locator('[data-hpp-action="follow"]').get_attribute("aria-pressed")=="true"
        page.locator('[data-hpp-action="episode"]').first.click()

        page.wait_for_function("""() => {
          const video=document.querySelector('#hpp-vod-player video');
          return video && video.videoWidth === 320 && video.currentTime > 2.5;
        }""", timeout=10000)
        check_safe()
        def check_controls():
            player=page.locator("#hpp-vod-player").bounding_box()
            controls=page.locator(".hpp-library-actions").bounding_box()
            assert 0 <= controls["y"] - player["y"] - player["height"] < 100, (player,controls)
            assert page.locator(".hpp-results").is_hidden()
        check_controls()
        page.set_viewport_size({"width":390,"height":844})
        check_controls()
        page.set_viewport_size({"width":1280,"height":800})
        count=len(grants)
        page.go_back()
        page.locator("#hpp-vod-player").wait_for(state="hidden")
        page.locator('[data-hpp-action="episode"]').first.wait_for()
        page.go_back()
        page.locator('[data-hpp-action="episode"]').first.wait_for(state="hidden")
        page.locator('[data-hpp-action="detail"]').first.wait_for()
        page.go_forward()
        page.locator('[data-hpp-action="episode"]').first.wait_for()
        page.go_forward()
        page.wait_for_function("document.querySelector('#hpp-vod-player video')?.videoWidth===320")
        assert len(grants)>count
        page.evaluate("window.dispatchEvent(new CustomEvent('mytv:remote',{detail:{action:'navigateBack'}}))")
        page.locator("#hpp-vod-player").wait_for(state="hidden")
        print("PASS back/forward through plugin playback, detail and list, remote back")
        baseline=page.evaluate("async()=> (await import('/assets/playback-baseline.js')).getPlaybackBaseline()")
        assert baseline["byKind"]["hpp"]["startup"]["successes"]>=1,baseline
        print("PASS decoded 320px video across segment boundary and local HPP startup metrics")
        picker.click()
        page.get_by_role("button", name="普通测试", exact=True).click()
        assert page.locator("#hpp-vod-panel").is_hidden()
        assert page.locator(".vsearch input").input_value() == ""
        page.get_by_role("button", name="全部来源", exact=True).click()
        page.locator(".vtabs").get_by_text("收藏",exact=True).click()
        page.locator(".vbody .vcard").first.click()
        page.locator('[data-hpp-action="favorite"][aria-pressed=true]').wait_for()
        print("PASS library favorite, tracking and reopening plugin")
        page.set_viewport_size({"width": 390, "height": 844})
        page.route("**/api/hpp/*/play",lambda r:r.fulfill(status=502,json={
            "error":{"code":"hpp_dns_unavailable","message":"媒体主机解析暂时不可用，请稍后重试"}
        }),times=1)
        page.locator('[data-hpp-action="episode"]').first.tap()
        page.locator('[data-hpp-role="play-error"]:visible').wait_for()
        assert page.locator("#hpp-vod-player").is_hidden()
        page.locator('[data-hpp-action="retry"]').tap()
        page.wait_for_function("document.querySelector('#hpp-vod-player video')?.videoWidth===320")
        check_controls()
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        print("PASS mobile playback authorization failure, retry and adjacent controls")
        page.locator(".vod-source-info-current").tap()
        floating=page.locator(".source-info-popover")
        floating.wait_for()
        rect=floating.bounding_box()
        assert rect["x"]>=0 and rect["x"]+rect["width"]<=391
        page.keyboard.press("Escape")
        floating.wait_for(state="hidden")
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
        assert "全部来源" in picker.inner_text()
        assert page.locator(".vbody").is_visible()
        check_safe()
        page.go_back()
        assert not page.locator(".vprivate:visible").count()
        page.go_forward()
        assert not page.locator(".vprivate:visible").count()
        check_safe()
        print("PASS mobile PIN unlock, plugin isolation and relock")
        print("PASS picker → Worker search → detail → episodes → ordinary source")
        check_live()
        assert not errors, errors
    except Exception:
        print(page.locator("body").inner_text()[:650])
        raise
    finally:
        browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
