"""Use Python Playwright and local fixtures to verify live/VOD list return and first-frame startup.

Set CHROMIUM_PATH for a local Chromium binary and PUBLIC_ROOT for a built Pages directory.
All HTTP and media responses are intercepted and service workers are disabled.
"""
import argparse
import os
from collections import Counter
from pathlib import Path
from time import monotonic
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import expect, sync_playwright

root = Path(os.environ.get("PUBLIC_ROOT", Path(__file__).resolve().parents[1] / "public")).resolve()
state = {"user": "fixture-alice", "calls": Counter(), "unexpected": [], "errors": []}
count = 96
origin = "http://localhost"

def auth():
    user = state["user"]
    return {"user": {"id": user, "username": user}, "csrfToken": "fixture-token", "expiresAt": 4102444800000}

def catalog(source):
    group = "测试A分组" if source == "a" else "测试B分组"
    user = state["user"]
    return {"source": {"id": source, "name": "合成直播源 " + source, "versionId": source + "1"},
            "channels": [{"id": f"{user}-{source}-{i:03}", "name": f"{user} 频道 {source} {i:03}",
                          "title": f"{user} 频道 {source} {i:03}", "group": group, "lineCount": 1} for i in range(count)]}

def vod_data(params):
    user = state["user"]
    source = params.get("source", ["iq"])[0]
    index = params.get("page", ["1"])[0]
    category = params.get("category", ["all"])[0]
    if "id" in params:
        identifier = params["id"][0]
        source = identifier.split("-")[0]
        page_no, group, number = identifier.removeprefix(f"{source}-{user}-").split("-", 2)
        return {"id": identifier, "name": f"{user} 影片 {source} {page_no} {group} {number}",
                "year": "2026" if int(number) % 2 else "2025", "type": "电影",
                "episodes": ["第1集", "第2集"], "source": source, "desc": "合成详情"}
    return {"list": [
                {"id": f"{source}-{user}-{index}-{category}-{i:03}",
                 "name": f"{user} 影片 {source} {index} {category} {i:03}",
                 "type": "电影", "year": "2026" if i % 2 else "2025",
                 "options": [{"id": f"{source}-{user}-{index}-{category}-{i:03}", "sourceId": source,
                              "source": "合成点播 A" if source == "iq" else "合成点播 B"}],
                 "hits": 10 + i}
                for i in range(count)
            ],
            "categories": [{"id": "action", "name": "合成分类"}], "more": index == "1"}

def handle(route):
    req = route.request
    parsed = urlsplit(req.url)
    if parsed.hostname != "localhost":
        state["unexpected"].append(req.url)
        return route.abort()
    path = parsed.path
    params = parse_qs(parsed.query)
    if path.startswith("/api/"):
        state["calls"][(state["user"], req.method, path)] += 1
    if path == "/api/me":
        return route.fulfill(json=auth())
    if path == "/api/auth/login":
        state["user"] = req.post_data_json["username"]
        return route.fulfill(json=auth())
    if path == "/api/live/sources":
        return route.fulfill(json={"defaultSourceId": "a", "sources": [
            {"id": source, "name": "合成直播源 " + source, "channelCount": count, "versionId": source + "1"} for source in "ab"]})
    if path == "/api/live/catalog":
        source = params["sourceId"][0]
        return route.fulfill(json=catalog(source))
    if path == "/api/vod":
        return route.fulfill(json=vod_data(params))
    if path == "/api/play":
        return route.fulfill(json={"url": "/p/demo.m3u8?fixture_ticket=hold", "kind": "hls", "leaseId": "fixture-lease",
                                  "lineIndex": 0, "lineCount": 1})
    fixtures = {
        "/api/auth/setup-status": {},
        "/api/auth/logout": {},
        "/api/epg": {"programmes": []},
        "/api/hpp": {"plugins": []},
        "/api/preferences": {},
        "/api/privacy": {"pinSet": True, "unlocked": False},
        "/api/sync": {"uid": state["user"], "rows": [], "cursor": 0, "more": False},
        "/api/v1/sources": {"sources": []},
        "/api/vod/sources": {"sources": [
            {"id": "iq", "name": "合成点播 A", "builtin": True},
            {"id": "xa", "name": "合成点播 B", "builtin": True}]},
        "/api/vod/meta": {"enabled": False},
        "/api/hghub/providers": {},
        "/api/hghub/library": {},
        "/api/music/recommendations": {"forYou": [], "discover": [], "topLiked": []},
        "/api/play/started": {},
        "/api/health": {},
        "/api/play/stop": {},
    }
    if path in fixtures:
        return route.fulfill(json=fixtures[path])
    if path.startswith("/api/"):
        state["unexpected"].append(req.method + " " + path)
        return route.fulfill(status=404, json={"error": "unmocked request"})
    if path.startswith("/p/demo"):
        path = "/examples/" + Path(path).name
    file = (root / ("index.html" if path in ("/", "/live", "/vod", "/music", "/login") else path.lstrip("/"))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    state["unexpected"].append(path)
    return route.abort()

def start(browser, path):
    page = browser.new_page(service_workers="block", viewport={"width": 1280, "height": 720})
    page.route("**/*", handle)
    page.on("pageerror", lambda error: state["errors"].append(str(error)))
    page.set_default_timeout(8000)
    page.goto(origin + path)
    return page

def nav(page, key, *, preserve_focus=False):
    link = page.locator("#nav-" + key)
    if preserve_focus:
        # Probe browser Back with the list item still focused when history captures it.
        link.evaluate("(anchor) => anchor.click()")
    else:
        link.click()
    expect(page).to_have_url(origin + "/" + key)

def counters(path, method="GET"):
    return state["calls"][(state["user"], method, path)]

def check_or_record(description, observed, expected, baseline=False):
    print(description, observed, "expected", expected, flush=True)
    if not baseline:
        assert observed == expected, (description, observed, expected)

def restore_live(page, position, focus_id, baseline=False):
    page.locator('button[data-action="play-channel"]').first.wait_for()
    page.wait_for_timeout(160)
    actual = page.evaluate("""() => ({
      search: document.querySelector('#channel-search').value,
      group: document.querySelector('#group-nav button[aria-pressed=true]')?.dataset.groupName || '',
      top: Math.round(document.querySelector('#channel-list').scrollTop),
      focus: document.activeElement?.dataset.channelId || '',
      source: document.querySelector('#source-select').value,
    })""")
    check_or_record("live return", actual, {"search": "频道", "group": "测试B分组", "top": position, "focus": focus_id, "source": "b"}, baseline)

def choose_vod(page, name):
    page.locator(".vod-source-picker button.vod-picker-select").click()
    page.get_by_role("button", name=name, exact=True).click()

def vod_list_state(page):
    page.locator(".vbody .vcard").first.wait_for()
    page.wait_for_timeout(150)
    return page.evaluate("""() => ({
      top: Math.round(scrollY),
      focus: document.activeElement?.dataset.vodId || '',
      year: document.querySelector('[data-vod-filter=year]')?.value || '',
      category: document.querySelector('.vod-category-picker select')?.value || '',
      page: document.querySelector('.vpager span')?.textContent || '',
      first: document.querySelector('.vbody .vcard')?.title || '',
    })""")


def check_list_returns(browser, baseline):
    page = start(browser, "/live")
    live_list = page.locator("#channel-list")
    expect(live_list.locator('button[data-action="play-channel"]')).to_have_count(count * 2)
    page.locator("#source-select").select_option("b", force=True)
    page.locator('#group-nav button[data-group-name="测试B分组"]').click()
    page.locator("#channel-search").fill("频道")
    expect(live_list.locator('button[data-action="play-channel"]')).to_have_count(count)
    live_list.evaluate("(list) => { list.scrollTop = 1440 }")
    focus_button = live_list.locator('button[data-action="play-channel"]').nth(32)
    focus_button.click()
    page.wait_for_function("document.querySelector('#video-player')?.currentTime > 0.1")
    live_list.evaluate("(list) => { list.scrollTop = 1440 }")
    focus_button.evaluate("(btn) => btn.focus({preventScroll:true})")
    position = live_list.evaluate("(list) => Math.round(list.scrollTop)")
    focus_id = focus_button.get_attribute("data-channel-id")
    assert position >= 1000, position
    before_catalog = counters("/api/live/catalog")
    before_lease = counters("/api/play", "POST")
    nav(page, "vod", preserve_focus=True)
    page.go_back()
    expect(page).to_have_url(origin + "/live")
    restore_live(page, position, focus_id)
    page.wait_for_function("document.querySelector('#video-player')?.currentTime > 0.1")
    assert counters("/api/play", "POST") == before_lease + 1, state["calls"]
    page.go_forward()
    expect(page).to_have_url(origin + "/vod")
    nav(page, "live")
    restore_live(page, position, focus_id, baseline)
    assert counters("/api/live/catalog") == before_catalog, state["calls"]
    assert counters("/api/play", "POST") == before_lease + 1, state["calls"]
    assert page.locator("#video-player").evaluate("(video) => video.paused")
    page.context.close()

    page = start(browser, "/vod")
    page.locator(".vbody .vcard").first.wait_for()
    choose_vod(page, "合成点播 A")
    page.get_by_label("选择片源分类").select_option("action")
    page.locator("[data-vod-pager=next]").first.click()
    expect(page.locator(".vpager span")).to_have_text("第 2 页")
    page.locator("[data-vod-filter=year]").select_option("2026")
    row = page.locator(".vbody .vcard").nth(30)
    row.wait_for()
    row.evaluate("(button) => button.scrollIntoView({block:'center'})")
    row.evaluate("(button) => button.focus({preventScroll:true})")
    expected = vod_list_state(page)
    assert expected["top"] > 1000 and expected["focus"] and expected["year"] == "2026" and expected["category"] == "action", expected
    row.evaluate("(button) => button.click()")
    page.locator("[data-vod-action=back]").wait_for()
    before_lease = counters("/api/play", "POST")
    page.locator(".vbody .vepisodes [data-vod-episode]").first.click()
    page.wait_for_function("document.querySelector('.vstage video')?.currentTime > 0.1")
    nav(page, "live")
    nav(page, "vod")
    check_or_record("VOD route return from playback", vod_list_state(page), expected, baseline)
    if not baseline:
        assert counters("/api/play", "POST") == before_lease + 1, state["calls"]
        assert page.locator(".vstage video").count() == 0
        choose_vod(page, "合成点播 B")
        fresh = vod_list_state(page)
        assert "xa 1 all" in fresh["first"] and fresh["top"] == 0 and not fresh["year"], fresh
        nav(page, "live")
        page.locator("#logout-btn").click()
        page.locator("#login-username").fill("fixture-bob")
        page.locator("#login-password").fill("fixture")
        page.locator("#login-form").evaluate("(form) => form.requestSubmit()")
        expect(page.locator("#channel-search")).to_have_value("")
        page.locator('#channel-list button[data-action="play-channel"]').first.wait_for()
        assert page.locator("#channel-list").evaluate("(list) => list.scrollTop") == 0
        assert "fixture-bob" in page.locator("#channel-list").inner_text()
        assert "fixture-alice" not in page.locator("#channel-list").inner_text()
        nav(page, "vod")
        next_user = vod_list_state(page)
        assert not next_user["year"] and next_user["top"] == 0 and "fixture-bob" in next_user["first"], next_user
        assert "/p/demo.m3u8" not in page.evaluate("JSON.stringify(history.state)")
    page.context.close()
    state["user"] = "fixture-alice"


def check_delayed_return(browser, interrupted):
    hold = False
    pending = []
    def intercept(route):
        url = urlsplit(route.request.url)
        params = parse_qs(url.query)
        if hold and url.hostname == "localhost" and url.path == "/api/vod" and params == {"source": ["iq"], "page": ["2"]}:
            pending.append((route, params))
            return
        handle(route)
    page = browser.new_page(service_workers="block", viewport={"width": 1280, "height": 720})
    page.set_default_timeout(8000)
    page.add_init_script("""(() => {const real = Date.now; window.__clockShift = 0;
      Date.now = () => real() + window.__clockShift;})()""")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: state["errors"].append(str(error)))
    page.goto("http://localhost/vod")
    page.locator(".vbody .vcard").first.wait_for()
    choose_vod(page, "合成点播 A")
    page.locator("[data-vod-pager=next]").click()
    page.locator("[data-vod-filter=year]").select_option("2026")
    item = page.locator(".vbody .vcard").nth(29)
    item.evaluate("(button) => button.scrollIntoView({block:'center'})")
    item.evaluate("(button) => button.focus({preventScroll:true})")
    anchor = page.evaluate("""() => {
      const row = [...document.querySelectorAll('.vbody .vcard')].find(node => {
         const rect = node.getBoundingClientRect(); return rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
      });
      return {id: row.dataset.vodId, top: row.getBoundingClientRect().top, scroll: scrollY,
              focus: document.activeElement.dataset.vodId};
    }""")
    assert anchor["scroll"] > 1000, anchor
    nav(page, "live")
    page.evaluate("window.__clockShift = 121000")
    hold = True
    nav(page, "vod")
    for _ in range(100):
        if pending:
            break
        page.wait_for_timeout(20)
    assert len(pending) == 1, (pending, state["calls"])
    if interrupted:
        # Keep the loading view scrollable so a real wheel action moves the viewport.
        loading_height = page.add_style_tag(content="body { min-height: 160vh; }")
        page.mouse.move(900, 560)
        page.mouse.wheel(0, 220)
        page.wait_for_function("scrollY > 100")
        user_scroll = page.evaluate("Math.round(scrollY)")
    route, params = pending.pop()
    data = vod_data(params)
    copies = [{**item, "id": f"iq-fixture-added-{i}", "name": f"额外条目 {i}",
               "options": [{**item["options"][0], "id": f"iq-fixture-added-{i}"}]}
              for i, item in enumerate(data["list"][:24])]
    data["list"][:0] = copies
    hold = False
    route.fulfill(json=data)
    original = page.locator('[data-vod-id="' + anchor["id"] + '"]')
    original.wait_for()
    if interrupted:
        loading_height.evaluate("(style) => style.remove()")
    page.wait_for_timeout(250)
    actual = page.evaluate("""(id) => {
      const row = [...document.querySelectorAll('.vbody .vcard')].find(node => node.dataset.vodId === id);
      return {top: row.getBoundingClientRect().top, scroll: scrollY, focus: document.activeElement?.dataset.vodId || ''};
    }""", anchor["id"])
    if interrupted:
        assert actual["scroll"] == user_scroll and not actual["focus"], (anchor, user_scroll, actual)
    else:
        assert abs(anchor["top"] - actual["top"]) <= 2 and actual["scroll"] > anchor["scroll"] and actual["focus"] == anchor["focus"], (anchor, actual)
    expect(page.locator("[data-vod-filter=year]")).to_have_value("2026")
    print(("PASS user wheel prevented delayed scroll/focus application" if interrupted else "PASS stable list anchor followed inserted preceding rows"), anchor, actual)
    page.context.close()


def check_cold_vod(browser, baseline):
    timings = {}
    held = {}
    side_paths = {"/api/v1/sources", "/api/preferences"}

    def intercept(route):
        url = urlsplit(route.request.url)
        params = parse_qs(url.query)
        if url.hostname == "localhost" and url.path in side_paths:
            held.setdefault(url.path, []).append(route)
            return
        if url.hostname == "localhost" and url.path == "/api/vod" and "id" in params:
            timings.setdefault("detailRequest", monotonic())
        if url.hostname == "localhost" and url.path == "/api/play":
            timings.setdefault("grantRequest", monotonic())
        return handle(route)

    page = browser.new_page(service_workers="block", viewport={"width": 1280, "height": 720})
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: state["errors"].append(str(error)))
    page.set_default_timeout(8000)
    page.goto("http://localhost/vod")
    card = page.locator(".vbody .vcard").first
    card.wait_for()
    started = monotonic()
    card.evaluate("(button) => button.click()")
    ep = page.locator(".vbody .vepisodes [data-vod-episode]").first
    ep.wait_for()
    timings["episodeReady"] = monotonic()
    page.evaluate("""() => {
      document.addEventListener('click', () => {
        const started = performance.now();
        const video = document.querySelector('.vstage video');
        video.requestVideoFrameCallback(now => { window.firstPresentedFrameMs = now - started; });
      }, {capture:true, once:true});
    }""")
    ep.click()
    page.wait_for_function("""() => {
      const video = document.querySelector('.vstage video');
      return video?.videoWidth === 320 && video.currentTime > 0.1;
    }""")
    timings["decoded"] = monotonic()
    results = {key: round((when - started) * 1000) for key, when in timings.items()}
    page.wait_for_function("Number.isFinite(window.firstPresentedFrameMs)")
    results["episodeClickToFrame"] = round(page.evaluate("window.firstPresentedFrameMs"))
    print("film click to request, episode controls, grant and decoded playback (ms)", results)
    print("metadata requests still held at decode", list(held))
    assert "/api/v1/sources" in held and "/api/preferences" in held, list(held)
    if not baseline:
        assert results["detailRequest"] < 250, results
        baseline_data = page.evaluate("""async () => {
          const {getPlaybackBaseline} = await import('/assets/playback-baseline.js');
          return getPlaybackBaseline().byKind.vod.firstFrame;
        }""")
        assert baseline_data["count"] == 1, baseline_data
        print("Application first-frame count and duration", baseline_data["count"], baseline_data["p50Ms"])
    assert not state["errors"] and not state["unexpected"], (state["errors"], state["unexpected"])
    for path, routes in held.items():
        for route in routes:
            route.fulfill(json={"sources": []} if path == "/api/v1/sources" else {})
    page.context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true", help="Report on a pre-0.16.3 build without requiring the new behavior")
    parser.add_argument("--cold-vod-only", action="store_true", help="Run only the stalled-metadata first-frame scenario")
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"),
                                     args=["--autoplay-policy=no-user-gesture-required"])
        if not args.cold_vod_only:
            check_list_returns(browser, args.baseline)
            if not args.baseline:
                check_delayed_return(browser, interrupted=False)
                check_delayed_return(browser, interrupted=True)
        check_cold_vod(browser, args.baseline)
        assert not state["errors"] and not state["unexpected"], (state["errors"], state["unexpected"])
        browser.close()


if __name__ == "__main__":
    main()
