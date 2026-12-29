"""Local SPA catalog regression using Python Playwright and synthetic responses.

CHROMIUM_PATH can select Chromium; PUBLIC_ROOT can select a built Pages directory.
Every request is intercepted and service workers are blocked.
"""
import os
from collections import Counter
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


root = Path(os.environ.get("PUBLIC_ROOT", Path(__file__).resolve().parents[1] / "public")).resolve()
origin = "http://localhost"
routes = {"/vod", "/music", "/radio", "/live", "/login"}
calls = Counter()
unexpected = []
errors = []
user = "fixture-alice"
radio_revision = 1
vod_revision = 1
pending_vod = []
hold_vod = False

VOD = "/api/vod"
RADIO = "/api/radio/catalog"
FACETS = "/api/radio/facets"
RADIO_SEARCH = "/api/radio/search"
CHARTS = "/api/music/charts"
PLAYLISTS = "/api/music/playlists"
RECOMMENDATIONS = "/api/music/recommendations"
HOT = "/api/music/hot-search"
MUSIC_SEARCH = "/api/music/search"


def auth():
    return {"user": {"id": user, "username": user}, "csrfToken": "fixture", "expiresAt": 4102444800000}


def track(title):
    return {
        "id": "mu_" + "2" * 32, "protocol": "lx", "platform": "tx", "trackId": "fixture-track",
        "title": title, "artist": "Synthetic artist", "durationMs": 150000, "qualities": ["128k"],
    }


def vod_payload(query):
    number = query.get("cat", query.get("source", "none"))
    index = query.get("page", "1")
    category = query.get("category", "default")
    name = f"{user}-vod-{number}-{index}-{category}"
    if "cat" in query:
        name += f"-version-{vod_revision}"
    film = {"id": name, "name": name, "type": "电影", "hits": 10, "hitsDay": 3, "hitsWeek": 7,
            "options": [{"id": name, "source": "模拟片源"}]}
    return {"list": [film], "more": index == "1", "categories": [{"id": "category-a", "name": "模拟分类"}]}


def intercept(route):
    global user
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        unexpected.append("external request")
        return route.abort()
    query = {key: values[0] for key, values in parse_qs(url.query).items()}
    if path.startswith("/api/"):
        calls[user, path] += 1
    if path == "/api/me":
        return route.fulfill(json=auth())
    if path == "/api/auth/login":
        user = request.post_data_json["username"]
        return route.fulfill(json=auth())
    if path == VOD:
        if hold_vod:
            pending_vod.append((route, query))
            return
        return route.fulfill(json=vod_payload(query))
    if path in (RADIO, RADIO_SEARCH):
        name = f"{user}-radio-{radio_revision}" if path == RADIO else f"station-{query.get('q', '')}"
        station = {"id": "fixture-radio", "title": name, "type": "radio", "sourceId": "fixture",
                   "countryCode": "CN", "countryName": "中国", "isLive": True,
                   "streams": [{"id": "fixture-stream", "codec": "AAC", "protocol": "hls", "hls": True}]}
        return route.fulfill(json={"stations": [station], "facets": {
            "countries": ["中国"], "languages": [], "genres": []}, "hasMore": False})
    if path == PLAYLISTS:
        return route.fulfill(json={"playlists": [{"id": "fixture-list", "title": user + "-playlist", "trackCount": 1}]})
    if path == RECOMMENDATIONS:
        title = f"{user}-recommendation-{calls[user, path]}"
        return route.fulfill(json={"forYou": [], "discover": [track(title)], "topLiked": [], "personalized": False})
    if path == MUSIC_SEARCH:
        title = f"track-{query.get('q')}-{query.get('platform', 'all')}"
        return route.fulfill(json={"items": [track(title)], "total": 1, "hasMore": False})
    if path == CHARTS:
        platform = query.get("platform", "tx")
        title = f"{user}-chart-{platform}"
        chart = {"id": "mc_" + "1" * 32, "protocol": "lx", "platform": platform, "groupTitle": "模拟榜单",
                 "title": title, "trackCount": 1}
        return route.fulfill(json={"platforms": [{"platform": platform, "groups": [
            {"title": "模拟榜单", "charts": [chart]}]}], "failures": []})
    if path == HOT:
        platform = query.get("platform", "tx")
        return route.fulfill(json={"platforms": [{"platform": platform, "words": [user + "-hot"]}], "failures": []})
    fixtures = {
        "/api/auth/logout": {},
        "/api/auth/setup-status": {},
        "/api/sync": {"uid": user, "rows": [], "cursor": 0, "more": False},
        "/api/vod/sources": {"sources": [{"id": "fixture-source", "name": "模拟片源", "builtin": True}]},
        "/api/v1/sources": {"sources": []},
        "/api/hpp": {"plugins": []},
        "/api/hghub/providers": {},
        "/api/hghub/library": {},
        "/api/privacy": {"pinSet": True, "unlocked": False},
        "/api/preferences": {},
        "/api/live/sources": {"sources": []},
        "/api/epg": {"programmes": []},
        "/api/music/recommend-tags": {"platforms": [], "failures": []},
        FACETS: {"countries": [{"code": "CN", "name": "中国"}], "languages": [], "genres": []},
    }
    if path in fixtures:
        return route.fulfill(json=fixtures[path])
    if path.startswith(("/api/", "/p/")):
        unexpected.append(request.method + " " + path)
        return route.fulfill(status=404, json={"error": "unmocked request"})
    file = (root / ("index.html" if path in routes else path.lstrip("/"))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    unexpected.append(path)
    route.abort()


def check_delta(before, path, count):
    actual = calls[user, path] - before[user, path]
    assert actual == count, (user, path, actual, count)


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None)
    page = browser.new_page(service_workers="block", viewport={"width": 1280, "height": 800})
    page.set_default_timeout(10000)
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(str(error)))

    def nav(panel):
        page.locator("#nav-" + panel).click()
        expect(page).to_have_url(origin + "/" + panel)

    def visible(label):
        expect(page.get_by_text(label, exact=True).first).to_be_visible()

    def vod_home():
        visible(f"{user}-vod-0-1-default-version-{vod_revision}")
        expect(page.locator(".vbody > .vsection .vgrid")).to_have_count(5)

    def radio_ready():
        visible(f"{user}-radio-{radio_revision}")

    def music_charts():
        page.locator('[data-music-home-discover-entry]').click()
        visible(user + "-chart-tx")

    page.goto(origin + "/vod")
    vod_home()
    assert calls[user, VOD] == 5, calls
    nav("radio")
    radio_ready()
    nav("music")
    expect(page.get_by_text(user + "-recommendation-1", exact=True).first).to_be_visible()
    music_charts()

    before = calls.copy()
    hold_vod = True
    nav("vod")
    vod_home()
    expect(page.locator(".vdiscover .vcard")).to_have_count(0)
    for _ in range(25):
        if len(pending_vod) == 5:
            break
        page.wait_for_timeout(40)
    check_delta(before, VOD, 5)
    vod_revision += 1
    hold_vod = False
    for request, query in pending_vod:
        request.fulfill(json=vod_payload(query))
    pending_vod.clear()
    expect(page.locator(".vdiscover").get_by_text(f"{user}-vod-0-1-default-version-2", exact=True).first).to_be_visible()
    page.locator('[data-vod-tab="榜单"]').click()
    visible("电影热播榜")
    expect(page.locator(".vbody > .vsection .vgrid")).to_have_count(5)
    check_delta(before, VOD, 5)
    print("PASS VOD shows warm shelves immediately, refreshes dynamic recommendations and reuses all lists for rankings")

    picker = page.locator(".vod-source-picker button.vod-picker-select")
    picker.click()
    page.get_by_role("button", name="模拟片源", exact=True).click()
    visible(user + "-vod-fixture-source-1-default")
    page.locator('[data-vod-pager="next"]').click()
    visible(user + "-vod-fixture-source-2-default")
    page.go_back()
    visible(user + "-vod-fixture-source-1-default")
    page.go_forward()
    visible(user + "-vod-fixture-source-2-default")
    check_delta(before, VOD, 7)
    page.locator('[data-vod-action="refreshCatalog"]').click()
    visible(user + "-vod-fixture-source-2-default")
    check_delta(before, VOD, 8)
    print("PASS VOD source pages have separate keys; back/forward reuse each page and refresh fetches again")

    nav("radio")
    radio_ready()
    check_delta(before, RADIO, 0)
    check_delta(before, FACETS, 0)
    radio_revision += 1
    page.locator('[data-radio-action="refresh"]').click()
    radio_ready()
    check_delta(before, RADIO, 1)
    search = page.get_by_role("searchbox", name="搜索电台")
    search.fill("fixture-one")
    visible("station-fixture-one")
    nav("live")
    nav("radio")
    search.fill("fixture-one")
    visible("station-fixture-one")
    check_delta(before, RADIO_SEARCH, 1)
    search.fill("fixture-two")
    visible("station-fixture-two")
    check_delta(before, RADIO_SEARCH, 2)
    print("PASS radio reuses the directory, facets and matching searches; refresh and a different query fetch")

    nav("music")
    expect(page.get_by_text(user + "-recommendation-2", exact=True).first).to_be_visible()
    music_charts()
    check_delta(before, PLAYLISTS, 0)
    check_delta(before, CHARTS, 0)
    check_delta(before, RECOMMENDATIONS, 1)
    check_delta(before, HOT, 1)
    print("PASS music returns from navigation with catalog reuse and fresh recommendations/hot search")

    def music_search(query, platform="all"):
        if platform != "all":
            page.get_by_label("音乐平台", exact=True).select_option(platform)
        page.get_by_role("searchbox", name="搜索音乐").fill(query)
        page.locator(".music-search-submit").click()
        visible(f"track-{query}-{platform}")

    music_search("fixture-track")
    nav("radio")
    radio_ready()
    nav("music")
    music_search("fixture-track")
    check_delta(before, MUSIC_SEARCH, 1)
    music_search("fixture-track", "tx")
    check_delta(before, MUSIC_SEARCH, 2)
    print("PASS music search reuses a matching query and separates platform filters")

    page.locator("#logout-btn").click()
    page.locator("#login-username").fill("fixture-bob")
    page.locator("#login-password").fill("fixture-password")
    page.locator("#login-form").evaluate("(form) => form.requestSubmit()")
    expect(page).to_have_url(origin + "/live")
    nav("vod")
    vod_home()
    nav("radio")
    radio_ready()
    nav("music")
    expect(page.get_by_text(user + "-recommendation-1", exact=True).first).to_be_visible()
    music_charts()
    music_search("fixture-track")
    assert all(calls[user, path] > 0 for path in [VOD, RADIO, FACETS, PLAYLISTS, CHARTS, RECOMMENDATIONS, HOT, MUSIC_SEARCH]), calls
    assert not errors, errors
    assert not unexpected, unexpected
    print("PASS actual logout and simulated account switch fetch new data across all three routes")
    browser.close()
