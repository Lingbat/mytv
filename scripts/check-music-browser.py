"""Repeatable local /music browser check (Playwright + Chromium).

All network traffic is intercepted: /api/music/* and /api/play are mocked in
memory, and the music stream is a generated HLS playlist built from the
checked-in demo TS segments. The script never contacts a public service and
never writes a real upstream URL or playback token to disk.
"""
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / "public"
events = []
errors = []
home_state = {"mode": "data"}
discovery_retry_state = {"charts_503_remaining": 0}

TRACKS = [
    {
        "id": "mu_11111111111111111111111111111111",
        "protocol": "lx",
        "platform": "qishui",
        "trackId": "7711446756395255843",
        "title": "起风了",
        "artist": "买辣椒也用券",
        "album": "起风了",
        "artwork": "/icons/icon-192.png",
        "durationMs": 269000,
        "qualities": ["128k", "320k"],
    },
    {
        "id": "mu_22222222222222222222222222222222",
        "protocol": "lx",
        "platform": "tx",
        "trackId": "102442116",
        "title": "夜曲",
        "artist": "周杰伦",
        "album": "十一月的萧邦",
        "artwork": "",
        "durationMs": 226000,
        "qualities": ["128k"],
    },
    {
        "id": "mu_33333333333333333333333333333333",
        "protocol": "lx",
        "platform": "wy",
        "trackId": "186016",
        "title": "晴天",
        "artist": "周杰伦",
        "album": "叶惠美",
        "artwork": "",
        "durationMs": 269000,
        "qualities": ["320k"],
    },
]

ENTITIES = [
    {
        "id": "me_artist_1",
        "entityType": "artist",
        "protocol": "lx",
        "platform": "kw",
        "trackId": "artist-1",
        "title": "周杰伦",
        "artist": "周杰伦",
        "artwork": "/icons/icon-192.png",
        "description": "华语流行歌手",
        "trackCount": 30,
    },
    {
        "id": "me_album_1",
        "entityType": "album",
        "protocol": "lx",
        "platform": "kw",
        "trackId": "album-1",
        "title": "十一月的萧邦",
        "artist": "周杰伦",
        "artwork": "",
        "description": "第六张录音室专辑",
        "trackCount": 2,
    },
    {
        "id": "me_playlist_1",
        "entityType": "playlist",
        "protocol": "lx",
        "platform": "wy",
        "trackId": "playlist-1",
        "title": "周杰伦精选",
        "artist": "编辑",
        "artwork": "",
        "description": "精选作品合集",
        "trackCount": 12,
    },
]

RECOMMEND_SHEET_ENTITIES = [
    {
        "id": "me_sheet_1",
        "entityType": "playlist",
        "protocol": "lx",
        "platform": "tx",
        "trackId": "sheet-1",
        "title": "通勤精选",
        "artist": "编辑",
        "artwork": "/icons/icon-192.png",
        "description": "适合通勤的 playlist",
        "trackCount": 20,
    },
    {
        "id": "me_sheet_2",
        "entityType": "playlist",
        "protocol": "lx",
        "platform": "tx",
        "trackId": "sheet-2",
        "title": "夜晚放松",
        "artist": "编辑",
        "artwork": "",
        "description": "夜晚放松歌单",
        "trackCount": 15,
    },
]

CHART_ID_TX = "mc_" + "1" * 32
CHART_ID_KW = "mc_" + "2" * 32

CHART_TX = {
    "id": CHART_ID_TX,
    "protocol": "lx",
    "platform": "tx",
    "groupTitle": "热门榜",
    "title": "QQ 热歌榜",
    "description": "实时热门歌曲",
    "artwork": "/icons/icon-192.png",
    "trackCount": 100,
}

CHART_TX_STYLE = {
    "id": "mc_" + "3" * 32,
    "protocol": "lx",
    "platform": "tx",
    "groupTitle": "风格榜",
    "title": "华语流行榜",
    "description": "华语流行趋势",
    "artwork": "",
    "trackCount": 50,
}

CHART_KW = {
    "id": CHART_ID_KW,
    "protocol": "lx",
    "platform": "kw",
    "groupTitle": "热门榜",
    "title": "酷我热歌榜",
    "description": "酷我热门",
    "artwork": "",
    "trackCount": 80,
}


def charts_response(platform):
    if platform == "kw":
        groups = [{"title": "热门榜", "charts": [CHART_KW]}]
    elif platform == "tx":
        groups = [
            {"title": "热门榜", "charts": [CHART_TX]},
            {"title": "风格榜", "charts": [CHART_TX_STYLE]},
        ]
    else:
        groups = []
    return {"platforms": [{"platform": platform, "groups": groups}], "failures": []}


def recommend_tags_response():
    return {
        "platforms": [{
            "platform": "tx",
            "groups": [
                {"title": "推荐", "tags": [{"id": "pinned-hot", "title": "精选推荐", "pinned": True}]},
                {
                    "title": "心情",
                    "tags": [
                        {"id": "calm", "title": "治愈", "pinned": False},
                        {"id": "night", "title": "夜晚", "pinned": False},
                    ],
                },
            ],
        }],
        "failures": [],
    }


def hot_search_response(platform):
    words = ["酷我热词", "夜曲"] if platform == "kw" else ["周杰伦", "起风了", "夜曲"]
    return {"platforms": [{"platform": platform, "words": words}], "failures": []}


fixtures = {
    "/api/me": {"user": {"id": "local", "username": "local"}, "csrfToken": "fixture"},
    "/api/privacy": {"pinSet": True, "unlocked": False},
    "/api/live/sources": {"sources": [{"id": "src", "name": "测试直播"}]},
    "/api/live/catalog": {
        "source": {"id": "src", "name": "测试直播"},
        "groups": [{"name": "频道", "count": 1}],
        "channels": [{"id": "test-tv", "title": "验证频道", "name": "验证频道", "group": "频道", "lineCount": 1}],
    },
    "/api/radio/catalog": {"stations": [], "facets": {"countries": [], "languages": [], "genres": []}, "generatedAt": "2026-12-25T00:00:00.000Z"},
    "/api/radio/facets": {"countries": [], "languages": [], "genres": []},
    "/api/epg": {"programmes": []},
    "/api/health": {},
    "/api/hpp": {"plugins": []},
    "/api/vod/sources": {"sources": []},
}

music_playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
for index in range(40):
    music_playlist += "#EXTINF:2.000000,\n"
    music_playlist += f"/p/music-demo{index % 2}.ts?n={index}\n"
music_playlist += "#EXT-X-ENDLIST\n"


def current_music_lease():
    for event in reversed(events):
        if event["type"] == "play" and event.get("audioType") == "music":
            return event.get("leaseId")
    return None


def search_response(entity_type, page_number):
    if entity_type == "music":
        if page_number <= 1:
            return {"items": TRACKS[:2], "hasMore": True, "total": len(TRACKS)}
        return {"items": TRACKS[2:], "hasMore": False, "total": len(TRACKS)}
    items = [entity for entity in ENTITIES if entity["entityType"] == entity_type]
    return {"items": items, "hasMore": False, "total": len(items)}


def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != "localhost":
        return route.abort()
    if path == "/api/music/recommendations":
        query = parse_qs(url.query)
        limit = (query.get("limit") or [""])[0]
        events.append({"type": "recommendations", "limit": limit})
        mode = home_state["mode"]
        if mode == "empty":
            payload = {
                "forYou": [],
                "discover": [],
                "topLiked": [],
                "personalized": False,
            }
        elif mode == "new_user":
            payload = {
                "forYou": [],
                "discover": [TRACKS[1]],
                "topLiked": [
                    {**TRACKS[0], "likeCount": 12, "rank": 1},
                    {**TRACKS[1], "likeCount": 5, "rank": 2},
                ],
                "personalized": False,
            }
        else:
            payload = {
                "forYou": [TRACKS[0]],
                "discover": [TRACKS[1]],
                "topLiked": [
                    {**TRACKS[0], "likeCount": 12, "rank": 1},
                    {**TRACKS[1], "likeCount": 5, "rank": 2},
                ],
                "personalized": True,
            }
        return route.fulfill(json=payload)
    if path.startswith("/api/music/audio-info/"):
        track_id = unquote(path.rsplit("/", 1)[-1])
        query = parse_qs(url.query)
        quality = (query.get("quality") or ["auto"])[0]
        events.append({"type": "audio-info", "trackId": track_id, "quality": quality})
        if track_id == TRACKS[1]["id"]:
            payload = {
                "trackId": track_id,
                "quality": quality,
                "kind": "hls",
                "mime": "application/vnd.apple.mpegurl",
                "codec": "aac",
                "bitrateKbps": 128,
                "sampleRateHz": None,
                "bitDepth": None,
                "channels": 2,
                "fileSizeBytes": None,
                "durationMs": 226000,
                "probeSource": "ffprobe+estimated",
                "probedAt": 1,
                "expiresAt": 2,
                "cached": False,
            }
        elif track_id == TRACKS[2]["id"]:
            payload = {
                "trackId": track_id,
                "quality": quality,
                "kind": "progressive",
                "mime": "audio/flac",
                "codec": "flac",
                "bitrateKbps": 1411,
                "sampleRateHz": 96000,
                "bitDepth": 24,
                "channels": 2,
                "fileSizeBytes": 31457280,
                "durationMs": 269000,
                "probeSource": "ffprobe",
                "probedAt": 1,
                "expiresAt": 2,
                "cached": False,
            }
        else:
            payload = {
                "trackId": track_id,
                "quality": quality,
                "kind": "progressive",
                "mime": "audio/mpeg",
                "codec": "mp3",
                "bitrateKbps": 320,
                "sampleRateHz": 44100,
                "bitDepth": 16,
                "channels": 2,
                "fileSizeBytes": 5242880,
                "durationMs": 269000,
                "probeSource": "ffprobe",
                "probedAt": 1,
                "expiresAt": 2,
                "cached": False,
            }
        return route.fulfill(json=payload)
    if path == "/api/music/charts":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        platform = query.get("platform", "tx") or "tx"
        events.append({
            "type": "charts",
            "platform": platform,
            "refresh": query.get("refresh", ""),
        })
        if discovery_retry_state["charts_503_remaining"] > 0:
            discovery_retry_state["charts_503_remaining"] -= 1
            return route.fulfill(status=503, json={
                "error": {
                    "code": "music_discovery_refreshing",
                    "message": "音乐发现数据正在刷新，请稍后重试",
                },
            })
        return route.fulfill(json=charts_response(platform))
    if path.startswith("/api/music/charts/"):
        chart_id = unquote(path.rsplit("/", 1)[-1])
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        events.append({"type": "chart-detail", "id": chart_id, "refresh": query.get("refresh", "")})
        chart = CHART_KW if chart_id == CHART_ID_KW else CHART_TX
        return route.fulfill(json={
            "chart": chart,
            "tracks": TRACKS[:2],
            "hasMore": False,
            "truncated": True,
        })
    if path == "/api/music/recommend-tags":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        events.append({
            "type": "recommend-tags",
            "platform": query.get("platform", "tx") or "tx",
            "refresh": query.get("refresh", ""),
        })
        payload = recommend_tags_response()
        platform = query.get("platform", "tx") or "tx"
        payload["platforms"][0]["platform"] = platform
        return route.fulfill(json=payload)
    if path == "/api/music/recommend-sheets":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        page_number = int(query.get("page", "1") or "1")
        events.append({
            "type": "recommend-sheets",
            "platform": query.get("platform", ""),
            "tagId": query.get("tagId", ""),
            "tagTitle": query.get("tagTitle", ""),
            "page": page_number,
            "refresh": query.get("refresh", ""),
        })
        if page_number <= 1:
            return route.fulfill(json={"items": [RECOMMEND_SHEET_ENTITIES[0]], "hasMore": True})
        return route.fulfill(json={"items": [RECOMMEND_SHEET_ENTITIES[1]], "hasMore": False})
    if path == "/api/music/hot-search":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        platform = query.get("platform", "tx") or "tx"
        events.append({
            "type": "hot-search",
            "platform": platform,
            "refresh": query.get("refresh", ""),
        })
        return route.fulfill(json=hot_search_response(platform))
    if path == "/api/music/search":
        query = {key: values[0] for key, values in parse_qs(url.query).items() if values}
        page_number = int(query.get("page", "1") or "1")
        entity_type = query.get("type", "music") or "music"
        record = {
            "type": "search",
            "q": query.get("q", ""),
            "searchType": entity_type,
            "page": page_number,
            "limit": query.get("limit", ""),
            "platform": query.get("platform", ""),
        }
        events.append(record)
        return route.fulfill(json=search_response(entity_type, page_number))
    if path.startswith("/api/music/entity/"):
        entity_id = path.rsplit("/", 1)[-1]
        query = parse_qs(url.query)
        page_number = int((query.get("page") or ["1"])[0] or "1")
        events.append({"type": "entity-detail", "id": entity_id, "page": page_number})
        entity = next(
            (item for item in ENTITIES + RECOMMEND_SHEET_ENTITIES if item["id"] == entity_id),
            None,
        )
        if entity is None:
            return route.fulfill(status=404, json={
                "error": {"code": "music_entity_not_found", "message": "音乐实体不存在"},
            })
        return route.fulfill(json={"entity": entity, "tracks": TRACKS[:2], "hasMore": False})
    if path == "/api/music/tracks":
        query = parse_qs(url.query)
        ids = [part for part in (query.get("ids") or [""])[0].split(",") if part]
        events.append({"type": "tracks", "ids": ids})
        by_id = {track["id"]: track for track in TRACKS}
        seen = set()
        tracks = []
        for track_id in ids:
            if track_id in seen:
                continue
            seen.add(track_id)
            if track_id in by_id:
                tracks.append(by_id[track_id])
        return route.fulfill(json={"tracks": tracks})
    if path == "/api/music/playlists":
        events.append({"type": "playlists"})
        if home_state["mode"] == "empty":
            return route.fulfill(json={"playlists": []})
        return route.fulfill(json={"playlists": [{
            "id": "pl_1",
            "title": "深夜电台",
            "description": "适合睡前的安静歌单",
            "cover": "/icons/icon-192.png",
            "trackCount": 2,
            "updatedAt": "2026-12-25T00:00:00.000Z",
        }]})
    if path == "/api/music/playlists/pl_1":
        events.append({"type": "playlist-detail", "id": "pl_1"})
        return route.fulfill(json={"playlist": {
            "id": "pl_1",
            "title": "深夜电台",
            "description": "适合睡前的安静歌单",
            "cover": "/icons/icon-192.png",
            "trackCount": 2,
            "updatedAt": "2026-12-25T00:00:00.000Z",
            "tracks": TRACKS[:2],
        }})
    if path.startswith("/api/music/lyric/"):
        track_id = path.rsplit("/", 1)[-1]
        events.append({"type": "lyric", "trackId": track_id})
        if track_id == "mu_11111111111111111111111111111111":
            return route.fulfill(json={
                "lyric": "[00:00.00]起风了\n[00:01.00]我曾难自拔于世界之大",
                "tlyric": "[00:00.00]The wind rises\n[00:01.00]I once could not free myself",
                "available": True,
            })
        return route.fulfill(json={"lyric": "", "tlyric": "", "available": False})
    if path == "/api/play":
        body = request.post_data_json or {}
        if body.get("audioType") == "music":
            lease = body.get("leaseId") or "lease-music-1"
            events.append({
                "type": "play",
                "audioType": "music",
                "itemId": body.get("itemId"),
                "streamId": body.get("streamId"),
                "leaseId": lease,
            })
            return route.fulfill(json={
                "url": "/p/music-demo.m3u8?ticket=" + str(len(events)),
                "leaseId": lease,
                "kind": "hls",
                "lineIndex": 0,
                "lineCount": 1,
                "streamId": body.get("streamId") or "auto",
                "expiresAt": 4102444800000,
                "leaseExpiresAt": 4102444800000,
            })
        lease = body.get("leaseId") or "lease-video-1"
        events.append({"type": "play", "audioType": "video", "channelId": body.get("channelId"), "leaseId": lease})
        return route.fulfill(json={
            "url": "/p/demo.m3u8?ticket=" + str(len(events)),
            "leaseId": lease,
            "kind": "hls",
            "lineIndex": 0,
            "lineCount": 1,
            "expiresAt": 4102444800000,
        })
    if path == "/api/play/renew":
        body = request.post_data_json or {}
        events.append({"type": "renew", "leaseId": body.get("leaseId")})
        return route.fulfill(json={"leaseId": body.get("leaseId"), "leaseExpiresAt": 4102444800000})
    if path == "/api/play/stop":
        body = request.post_data_json or {}
        events.append({"type": "stop", "leaseId": body.get("leaseId")})
        return route.fulfill(json={"ok": True})
    if path == "/api/play/started":
        body = request.post_data_json or {}
        events.append({"type": "started", "kind": body.get("kind")})
        return route.fulfill(json={"ok": True})
    if path == "/api/sync":
        if request.method == "POST":
            body = request.post_data_json or []
            return route.fulfill(json={"uid": "local", "accepted": [entry.get("stamp") for entry in body]})
        return route.fulfill(json={"uid": "local", "rows": [], "cursor": 0, "more": False, "policy": None})
    if path == "/p/music-demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", body=music_playlist)
    if path in ("/p/music-demo0.ts", "/p/music-demo1.ts"):
        file = root / "examples" / Path(path).name.replace("music-", "")
        return route.fulfill(status=200, content_type="video/mp2t", path=file)
    if path == "/p/demo.m3u8":
        return route.fulfill(status=200, content_type="application/vnd.apple.mpegurl", path=root / "examples/demo.m3u8")
    if path in ("/p/demo0.ts", "/p/demo1.ts"):
        return route.fulfill(status=200, content_type="video/mp2t", path=root / "examples" / Path(path).name)
    if path.startswith("/api/"):
        return route.fulfill(json=fixtures.get(path, {}))
    if path in ("/music", "/radio", "/live", "/vod", "/login", "/admin"):
        return route.fulfill(status=200, content_type="text/html", path=root / "index.html")
    file = (root / path.lstrip("/")).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def no_sensitive_storage(page):
    snapshot = page.evaluate("JSON.stringify([history.state, location.href, Object.entries(localStorage)])")
    assert "/p/" not in snapshot, snapshot
    assert "lease-" not in snapshot, snapshot
    assert "music-demo" not in snapshot, snapshot
    assert "ticket=" not in snapshot, snapshot




def open_dock_more(page):
    dock = page.locator('[data-audio-dock="true"]')
    expand = dock.locator('[data-audio-action="expand"]')
    details = page.locator("#" + expand.get_attribute("aria-controls"))
    if expand.get_attribute("aria-expanded") != "true":
        expand.click()
    details.wait_for(state="visible")
    return details


def close_dock_more(page):
    dock = page.locator('[data-audio-dock="true"]')
    expand = dock.locator('[data-audio-action="expand"]')
    details = page.locator("#" + expand.get_attribute("aria-controls"))
    if expand.get_attribute("aria-expanded") == "true":
        expand.click()
    details.wait_for(state="hidden")



def check_dock_text_and_popover_layout(page):
    dock = page.locator('[data-audio-dock="true"]')
    title = dock.locator('.audio-dock-title')
    meta = dock.locator('.audio-dock-meta')
    current_title = title.inner_text().strip()
    current_meta = meta.inner_text().strip()
    assert current_title and title.get_attribute("title") == current_title
    assert current_meta and meta.get_attribute("title") == current_meta
    assert current_title in (dock.locator('[data-audio-action="open"]').get_attribute("aria-label") or "")
    for width in (320, 390, 1280):
        page.set_viewport_size({"width": width, "height": 900})
        page.wait_for_timeout(100)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), width
        metrics = page.evaluate(
            """() => {
              const dock = document.querySelector('[data-audio-dock=true]');
              const title = dock.querySelector('.audio-dock-title');
              const meta = dock.querySelector('.audio-dock-meta');
              const lyric = dock.querySelector('[data-audio-lyric-line]');
              const lyricText = dock.querySelector('.audio-dock-lyric-text');
              const info = dock.querySelector('.audio-dock-info-block');
              const actions = dock.querySelector('.audio-dock-actions');
              const transport = dock.querySelector('.audio-dock-transport');
              const secondary = dock.querySelector('.audio-dock-secondary-actions');
              const saved = {
                titleText: title.textContent,
                titleAttr: title.getAttribute('title'),
                metaText: meta.textContent,
                metaAttr: meta.getAttribute('title'),
                metaAria: meta.getAttribute('aria-label'),
                lyricText: lyricText.textContent,
                lyricTitle: lyric.getAttribute('title'),
                lyricAria: lyric.getAttribute('aria-label'),
                lyricHidden: lyric.hidden,
              };
              lyric.hidden = true;
              const heightOriginalNoLyric = dock.getBoundingClientRect().height;
              const longTitle = ('超长中文标题无空格'.repeat(36) + ' Supercalifragilisticexpialidocious'.repeat(8)).slice(0, 360);
              const longMeta = ('演出者甲、演出者乙、演出者丙/专辑名称'.repeat(28) + ' ArtistWithoutSpaces'.repeat(18)).slice(0, 420);
              title.textContent = longTitle;
              title.setAttribute('title', longTitle);
              meta.textContent = longMeta;
              meta.setAttribute('title', longMeta);
              meta.setAttribute('aria-label', longMeta);
              const heightLongNoLyric = dock.getBoundingClientRect().height;
              lyricText.textContent = ('很长的当前歌词没有空格'.repeat(24) + ' current lyric line without spaces');
              lyric.hidden = false;
              const heightLongWithLyric = dock.getBoundingClientRect().height;
              const styleMetrics = el => {
                const s = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return {
                  whiteSpace: s.whiteSpace,
                  textOverflow: s.textOverflow,
                  overflow: s.overflow,
                  scrollWidth: el.scrollWidth,
                  clientWidth: el.clientWidth,
                  left: r.left,
                  right: r.right,
                  width: r.width,
                  height: r.height,
                };
              };
              const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
              const dockRect = rect(dock);
              const result = {
                title: styleMetrics(title),
                meta: styleMetrics(meta),
                lyric: styleMetrics(lyricText),
                info: rect(info),
                actions: rect(actions),
                transport: rect(transport),
                secondary: rect(secondary),
                dock: dockRect,
                heightOriginalNoLyric,
                heightLongNoLyric,
                heightLongWithLyric,
              };
              title.textContent = saved.titleText;
              title.setAttribute('title', saved.titleAttr || '');
              meta.textContent = saved.metaText;
              meta.setAttribute('title', saved.metaAttr || '');
              meta.setAttribute('aria-label', saved.metaAria || '');
              lyricText.textContent = saved.lyricText;
              lyric.setAttribute('title', saved.lyricTitle || '');
              lyric.setAttribute('aria-label', saved.lyricAria || '');
              lyric.hidden = saved.lyricHidden;
              return result;
            }"""
        )
        for label in ("title", "meta", "lyric"):
            m = metrics[label]
            assert m["whiteSpace"] == "nowrap", (width, label, m)
            assert m["textOverflow"] == "ellipsis", (width, label, m)
            assert m["overflow"] == "hidden", (width, label, m)
            assert m["scrollWidth"] > m["clientWidth"], (width, label, m)
        dock_box = metrics["dock"]
        assert dock_box["left"] >= -1 and dock_box["right"] <= width + 1, (width, dock_box)
        for key in ("info", "actions", "transport", "secondary"):
            child = metrics[key]
            assert child["left"] >= dock_box["left"] - 1, (width, key, child, dock_box)
            assert child["right"] <= dock_box["right"] + 1, (width, key, child, dock_box)
        assert abs(metrics["heightOriginalNoLyric"] - metrics["heightLongNoLyric"]) <= 1, (width, metrics)
        assert abs(metrics["heightLongNoLyric"] - metrics["heightLongWithLyric"]) <= 1, (width, metrics)
        volume_toggle = dock.locator('[data-audio-action="volume-toggle"]')
        volume_toggle.click()
        popover = dock.locator('[data-audio-volume-popover="true"]')
        popover.wait_for(state="visible")
        popover_box = popover.bounding_box()
        assert popover_box and popover_box["x"] >= -1, (width, popover_box)
        assert popover_box["x"] + popover_box["width"] <= width + 1, (width, popover_box)
        assert popover_box["y"] >= -1 and popover_box["y"] + popover_box["height"] <= 901, (width, popover_box)
        page.keyboard.press("Escape")
        popover.wait_for(state="hidden")
    page.set_viewport_size({"width": 1280, "height": 900})


def check_short_viewport_panels(page):
    dock = page.locator('[data-audio-dock="true"]')
    expand = dock.locator('[data-audio-action="expand"]')
    details = page.locator("#" + expand.get_attribute("aria-controls"))
    queue_button = dock.locator('[data-audio-action="queue"]')
    queue_panel = dock.locator('.audio-dock-queue-panel')
    for width, height in ((320, 480), (568, 320), (390, 844)):
        page.set_viewport_size({"width": width, "height": height})
        close_dock_more(page)
        if queue_button.get_attribute("aria-expanded") == "true":
            queue_button.click()
            queue_panel.wait_for(state="hidden")
        expand.click()
        details.wait_for(state="visible")
        assert queue_panel.is_hidden()
        box = dock.bounding_box()
        assert box and box["y"] >= -1 and box["y"] + box["height"] <= height + 1, (width, height, box)
        queue_button.click()
        queue_panel.wait_for(state="visible")
        details.wait_for(state="hidden")
        box = dock.bounding_box()
        assert box and box["y"] >= -1 and box["y"] + box["height"] <= height + 1, (width, height, box)
        expand.click()
        details.wait_for(state="visible")
        queue_panel.wait_for(state="hidden")
        box = dock.bounding_box()
        assert box and box["y"] >= -1 and box["y"] + box["height"] <= height + 1, (width, height, box)
        close_dock_more(page)
    page.set_viewport_size({"width": 1280, "height": 900})


def check_browser(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.add_init_script("try { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true }); } catch {}")
    page.route("**/*", intercept)
    page.on("pageerror", lambda error: errors.append(error.stack))
    page.set_default_timeout(9000)

    page.goto("http://localhost/music")
    page.locator(".music-app").wait_for()
    assert page.locator("#nav-music").get_attribute("aria-current") == "page"
    assert "is-active" in (page.locator("#nav-music").get_attribute("class") or "")
    nav_ids = page.evaluate("Array.from(document.querySelectorAll('.primary-nav > *')).map(n => n.id)")
    assert nav_ids == ["nav-live", "nav-vod", "nav-radio", "nav-music", "nav-remote"], nav_ids
    assert "音乐" in page.title()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('[data-music-home]').wait_for(state="visible")
    page.locator('[data-music-home-section="playlists"]').wait_for(state="visible")
    assert not any(e["type"] == "search" for e in events)
    assert any(e["type"] == "playlists" for e in events)
    assert page.locator('.music-tab[data-music-tab="home"]').get_attribute("aria-selected") == "true"
    assert page.locator('.music-tab[data-music-tab="home"]').get_attribute("aria-current") == "page"
    assert "深夜电台" in page.locator('[data-music-home-section="playlists"]').inner_text()
    assert page.locator(".music-tabs").get_attribute("role") == "tablist"
    nav_tabs = page.locator(".music-tabs [data-music-tab]")
    assert nav_tabs.count() == 7
    assert [nav_tabs.nth(i).inner_text() for i in range(7)] == ["首页", "发现", "歌单", "喜欢", "收藏", "最近", "设置"]
    assert page.locator("[data-music-home-discover-entry]").is_visible()
    assert page.locator('.music-tab[data-music-tab="search"]').count() == 0
    assert page.locator('.music-app').get_attribute("data-music-tab") == "home"
    assert page.locator("[data-music-search-types]").count() == 0
    assert page.locator("[data-music-sort]").count() == 0
    assert page.locator('[data-music-action="lyrics"]').count() == 0
    assert page.locator('[data-audio-action="lyrics"]').is_hidden()
    no_sensitive_storage(page)
    print("PASS /music route, home first screen, navigation position and playlist load")

    page.locator('[data-music-home-section="for-you"]').wait_for(state="visible")
    page.locator('[data-music-home-section="discover"]').wait_for(state="visible")
    page.locator('[data-music-home-section="top-liked"]').wait_for(state="visible")
    recommendation_event = [e for e in events if e["type"] == "recommendations"][-1]
    assert recommendation_event["limit"] == "6", recommendation_event
    assert "起风了" in page.locator('[data-music-home-section="for-you"]').inner_text()
    assert "夜曲" in page.locator('[data-music-home-section="discover"]').inner_text()
    top_liked = page.locator('[data-music-home-section="top-liked"]')
    top_liked_text = top_liked.inner_text()
    assert "全站喜欢榜" in top_liked_text and "新歌速递" in page.locator('[data-music-home-section="discover"]').inner_text()
    assert "第 1 名" in top_liked_text and "12 人喜欢" in top_liked_text, top_liked_text
    assert "第 2 名" in top_liked_text and "5 人喜欢" in top_liked_text, top_liked_text
    assert page.locator('[data-music-action="random-play"]').is_enabled()
    home_info_trigger = page.locator(
        '[data-music-home-section="for-you"] [data-music-action="audio-info"]'
    ).first
    home_info_trigger.click()
    info_panel = page.locator('[data-music-audio-info-panel]')
    info_panel.wait_for(state="visible")
    page.locator('[data-music-audio-info-field="format"]').wait_for(state="visible")
    assert info_panel.get_attribute("role") == "dialog"
    assert info_panel.get_attribute("aria-modal") == "true"
    assert "MP3" in page.locator('[data-music-audio-info-field="format"]').inner_text()
    assert "320 kbps" in page.locator('[data-music-audio-info-field="bitrate"]').inner_text()
    assert "44100 Hz" in page.locator('[data-music-audio-info-field="sample-rate"]').inner_text()
    assert "16 bit" in page.locator('[data-music-audio-info-field="bit-depth"]').inner_text()
    assert "2 声道" in page.locator('[data-music-audio-info-field="channels"]').inner_text()
    assert "5.00 MB" in page.locator('[data-music-audio-info-field="file-size"]').inner_text()
    home_info_event = [e for e in events if e["type"] == "audio-info"][-1]
    assert home_info_event["trackId"] == TRACKS[0]["id"], home_info_event
    assert home_info_event["quality"] == "auto", home_info_event
    page.locator('[data-music-action="close-audio-info"]').click()
    page.locator('[data-music-audio-info-dialog]').wait_for(state="hidden")
    assert page.evaluate(
        "document.activeElement === document.querySelector('[data-music-home-section=\"for-you\"] [data-music-action=\"audio-info\"]')"
    )
    print("PASS home recommendations render and MP3 audio info dialog")

    page.locator(".music-search-input").fill("周杰伦")
    page.locator(".music-search-submit").click()
    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-app").get_attribute("data-music-tab") == "search"
    assert page.locator('[role="tabpanel"]#music-panel').get_attribute("aria-label") == "搜索结果"
    assert page.locator(".music-tabs [aria-selected=true]").count() == 0
    assert page.locator(".music-search-types").get_attribute("role") == "tablist"
    assert page.locator(".music-search-view-actions [data-music-action=search-home]").is_visible()
    assert page.locator(".music-search-view-actions [data-music-action=search-clear]").is_visible()
    search_event = [e for e in events if e["type"] == "search"][-1]
    assert search_event["q"] == "周杰伦", search_event
    assert search_event["searchType"] == "music", search_event
    assert search_event["page"] == 1 and search_event["limit"] == "20", search_event
    assert search_event["platform"] == "", search_event
    assert page.locator(".music-track").count() == 2
    first = page.locator('[data-music-id="mu_11111111111111111111111111111111"]')
    assert "起风了" in first.inner_text()
    assert "买辣椒也用券" in first.inner_text()
    assert "4:29" in first.inner_text()
    assert "汽水" in first.inner_text()
    assert page.locator(".music-track img").count() == 1
    page.locator('[data-music-action="load-more-search"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 3")
    paged = [e for e in events if e["type"] == "search"][-1]
    assert paged["page"] == 2, paged
    assert page.locator('[data-music-action="load-more-search"]').count() == 0
    page.locator(
        '[data-music-audio-info="' + TRACKS[2]["id"] + '"]'
    ).click()
    info_panel.wait_for(state="visible")
    page.locator('[data-music-audio-info-field="format"]').wait_for(state="visible")
    assert "FLAC" in page.locator('[data-music-audio-info-field="format"]').inner_text()
    assert "96000 Hz" in page.locator('[data-music-audio-info-field="sample-rate"]').inner_text()
    assert "24 bit" in page.locator('[data-music-audio-info-field="bit-depth"]').inner_text()
    assert "30.0 MB" in page.locator('[data-music-audio-info-field="file-size"]').inner_text()
    flac_event = [e for e in events if e["type"] == "audio-info"][-1]
    assert flac_event["trackId"] == TRACKS[2]["id"] and flac_event["quality"] == "auto", flac_event
    page.locator('[data-music-action="close-audio-info"]').click()
    page.locator('[data-music-audio-info-dialog]').wait_for(state="hidden")
    print("PASS FLAC audio info fields and quality query")

    page.locator(".music-platform-select").select_option("tx")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    platform_search = [e for e in events if e["type"] == "search"][-1]
    assert platform_search["platform"] == "tx" and platform_search["page"] == 1, platform_search
    assert platform_search["searchType"] == "music", platform_search
    page.locator(".music-platform-select").select_option("")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    print("PASS music search, platform filter and pagination")

    page.locator('[data-music-track="mu_11111111111111111111111111111111"]').click()
    page.locator("audio[data-mytv-audio]").wait_for(state="attached")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.5 && !document.querySelector('audio[data-mytv-audio]').paused")
    play_event = next(e for e in events if e["type"] == "play" and e.get("audioType") == "music")
    assert play_event["itemId"] == "mu_11111111111111111111111111111111", play_event
    assert play_event["streamId"] == "320k", play_event
    page.wait_for_function("document.querySelector('[data-music-id=mu_11111111111111111111111111111111]').getAttribute('aria-current') === 'true'")
    first = page.locator('[data-music-id="mu_11111111111111111111111111111111"]')
    assert "is-current" in (first.get_attribute("class") or "")
    assert "is-playing" in (first.get_attribute("class") or "")
    assert "播放中" in first.inner_text()
    dock = page.locator('[data-audio-dock="true"]')
    dock.wait_for(state="visible")
    assert "起风了" in dock.inner_text()
    expand = dock.locator('[data-audio-action="expand"]')
    dock_details = page.locator("#" + expand.get_attribute("aria-controls"))
    assert expand.get_attribute("aria-expanded") == "false"
    assert dock_details.is_hidden()
    progress_strip = dock.locator('.audio-dock-progress-wrap')
    assert progress_strip.is_visible()
    assert dock.locator('.audio-dock-progress-time').is_visible()
    seek = dock.locator('[data-audio-action="seek"]')
    assert seek.is_visible()
    seek_box = seek.bounding_box()
    assert seek_box and seek_box["width"] > 80, seek_box
    open_dock_more(page)
    dock_favorite = dock.locator('[data-audio-action="favorite"]')
    assert dock_favorite.is_visible()
    assert dock_favorite.get_attribute("aria-pressed") == "false"
    assert "喜欢 起风了" in (dock_favorite.get_attribute("aria-label") or "")
    play_mode = dock.locator('[data-audio-action="play-mode"]')
    assert play_mode.is_visible()
    assert play_mode.get_attribute("data-play-mode") == "order"
    for expected_mode in ("all", "one", "shuffle", "order"):
        play_mode.click()
        page.wait_for_function(
            "(expected) => document.querySelector('[data-audio-dock=true] [data-audio-action=play-mode]')?.getAttribute('data-play-mode') === expected",
            arg=expected_mode,
        )
    assert "顺序" in (play_mode.get_attribute("aria-label") or "")
    long_play = dock.locator('[data-audio-action="long-play"]')
    assert long_play.is_visible()
    assert dock.get_attribute("data-long-play") == "false"
    assert long_play.get_attribute("aria-pressed") == "false"
    assert "已关闭" in (long_play.get_attribute("aria-label") or "")
    assert "已关闭" in (long_play.get_attribute("title") or "")
    long_play.focus()
    page.keyboard.press("Space")
    page.wait_for_function(
        "document.querySelector('[data-audio-dock=true]').dataset.longPlay === 'true' "
        "&& document.querySelector('[data-audio-dock=true] [data-audio-action=long-play]').getAttribute('aria-pressed') === 'true'"
    )
    assert "已开启" in (long_play.get_attribute("aria-label") or "")
    assert "已开启" in (long_play.get_attribute("title") or "")
    print("PASS long-play switch is keyboard accessible and syncs dock state")
    assert page.wait_for_function("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === '起风了'")
    no_sensitive_storage(page)
    print("PASS track click writes music AudioItem queue, /api/play audioType=music and highlights playback")

    stream_select = page.locator('[data-audio-action="stream"]')
    assert stream_select.is_visible()
    stream_select.select_option("320k")
    for _ in range(30):
        plays = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"]
        if plays and plays[-1].get("streamId") == "320k":
            break
        page.wait_for_timeout(100)
    switched_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert switched_play["streamId"] == "320k", switched_play
    page.wait_for_timeout(250)
    page.locator('[data-music-id="' + TRACKS[0]["id"] + '"] [data-music-action="audio-info"]').click()
    info_panel.wait_for(state="visible")
    page.locator('[data-music-audio-info-field="format"]').wait_for(state="visible")
    quality_event = [e for e in events if e["type"] == "audio-info"][-1]
    assert quality_event["trackId"] == TRACKS[0]["id"], quality_event
    assert quality_event["quality"] == "320k", quality_event
    assert "当前音质：320k" in info_panel.inner_text()
    assert "320 kbps" in page.locator('[data-music-audio-info-field="bitrate"]').inner_text()
    page.locator('[data-music-action="close-audio-info"]').click()
    page.locator('[data-music-audio-info-dialog]').wait_for(state="hidden")
    print("PASS audio info uses current AudioSession quality query")

    inline_lyric = dock.locator('[data-audio-lyric-line]')
    inline_lyric.wait_for(state="visible")
    assert inline_lyric.inner_text().strip() != ""
    assert inline_lyric.get_attribute("aria-live") is None
    inline_style = inline_lyric.locator('.audio-dock-lyric-text').evaluate(
        "el => { const s = getComputedStyle(el); return { whiteSpace: s.whiteSpace, textOverflow: s.textOverflow, overflow: s.overflow }; }"
    )
    assert inline_style["whiteSpace"] == "nowrap", inline_style
    assert inline_style["textOverflow"] == "ellipsis", inline_style
    assert inline_style["overflow"] == "hidden", inline_style
    lyrics_entry = page.locator('[data-audio-action="lyrics"]')
    assert lyrics_entry.is_visible()
    assert page.locator('[data-music-action="lyrics"]').count() == 0
    assert lyrics_entry.get_attribute("aria-pressed") == "false"
    inline_lyric.click()
    lyrics_panel = page.locator('[data-music-lyrics-panel]')
    lyrics_panel.wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('[data-music-lyric-line]').first.wait_for()
    lyric_line_count = page.locator('[data-music-lyric-line]').count()
    assert lyric_line_count == 2, (lyric_line_count, lyrics_panel.inner_text(), [e for e in events if e["type"] == "lyric"])
    assert "起风了" in lyrics_panel.inner_text()
    assert "The wind rises" in lyrics_panel.inner_text()
    assert any(e["type"] == "lyric" and e["trackId"] == "mu_11111111111111111111111111111111" for e in events)
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 1.25")
    page.wait_for_function("document.querySelectorAll('[data-music-lyric-line]')[1].getAttribute('aria-current') === 'true'")
    assert page.locator('[data-music-lyric-line]').nth(0).get_attribute("aria-current") is None
    assert lyrics_entry.get_attribute("aria-pressed") == "true"
    page.locator('[data-music-action="close-lyrics"]').click()
    lyrics_panel.wait_for(state="hidden")
    assert lyrics_entry.get_attribute("aria-pressed") == "false"
    assert page.evaluate("document.activeElement === document.querySelector('[data-audio-action=lyrics]')")
    no_sensitive_storage(page)
    print("PASS inline lyric line opens full lyrics, bilingual lines, timed highlight and close")

    page.locator('[data-audio-action="mini"]').click()
    music_mini = page.locator('[data-audio-mini-player]')
    music_mini.wait_for(state="visible")
    mini_lyric = music_mini.locator('.audio-mini-lyric')
    mini_lyric.wait_for(state="visible")
    page.wait_for_function(
        "document.querySelector('[data-audio-mini-player] .audio-mini-lyric')?.textContent.includes('我曾难自拔于世界之大')"
    )
    lyric_style = mini_lyric.evaluate(
        "el => { const s = getComputedStyle(el); return { whiteSpace: s.whiteSpace, textOverflow: s.textOverflow }; }"
    )
    assert lyric_style["whiteSpace"] == "nowrap", lyric_style
    assert lyric_style["textOverflow"] == "ellipsis", lyric_style
    lyric_box = mini_lyric.bounding_box()
    controls_box = music_mini.locator('.audio-mini-controls').bounding_box()
    assert lyric_box and controls_box
    assert lyric_box["y"] + lyric_box["height"] <= controls_box["y"] + 1, (lyric_box, controls_box)
    assert music_mini.locator('[data-audio-action="toggle-play"]').is_visible()
    assert music_mini.locator('[data-audio-action="close"]').is_visible()
    music_mini.locator('[data-audio-action="close"]').click()
    music_mini.wait_for(state="detached")
    print("PASS music mini player renders the current lyric line without covering controls")

    page.locator('[data-music-track="mu_11111111111111111111111111111111"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').paused === true")
    page.wait_for_function("document.querySelector('[data-music-id=mu_11111111111111111111111111111111]').textContent.includes('已暂停')")
    page.locator('[data-music-track="mu_11111111111111111111111111111111"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.5 && !document.querySelector('audio[data-mytv-audio]').paused")
    page.locator('[data-music-track="mu_22222222222222222222222222222222"]').click()
    page.wait_for_function("document.querySelector('[data-music-id=mu_22222222222222222222222222222222]').getAttribute('aria-current') === 'true'")
    second_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert second_play["itemId"] == "mu_22222222222222222222222222222222", second_play
    assert dock.get_attribute("data-long-play") == "true"
    assert long_play.get_attribute("aria-pressed") == "true"
    long_play.click()
    page.wait_for_function(
        "document.querySelector('[data-audio-dock=true]').dataset.longPlay === 'false' "
        "&& document.querySelector('[data-audio-dock=true] [data-audio-action=long-play]').getAttribute('aria-pressed') === 'false'"
    )
    assert "已关闭" in (long_play.get_attribute("aria-label") or "")
    print("PASS pause/resume toggle, long-play persistence across track switch and switching tracks moves highlight")

    close_dock_more(page)
    queue_button = dock.locator('[data-audio-action="queue"]')
    assert queue_button.is_visible()
    queue_panel_id = queue_button.get_attribute("aria-controls")
    queue_panel = page.locator("#" + queue_panel_id)
    queue_button.click()
    queue_panel.wait_for(state="visible")
    assert queue_button.get_attribute("aria-expanded") == "true"
    assert queue_panel.locator('[data-audio-queue-id="' + TRACKS[1]["id"] + '"]').get_attribute("aria-current") == "true"
    assert queue_panel.locator('[data-audio-queue-id="' + TRACKS[0]["id"] + '"]').count() == 1
    page.keyboard.press("Escape")
    queue_panel.wait_for(state="hidden")
    assert queue_button.get_attribute("aria-expanded") == "false"
    assert page.evaluate("document.activeElement === document.querySelector('[data-audio-action=queue]')")

    queue_button.click()
    queue_panel.wait_for(state="visible")
    queue_panel.locator('[data-audio-queue-id="' + TRACKS[0]["id"] + '"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true] .audio-dock-title')?.textContent === '起风了'")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.25 && !document.querySelector('audio[data-mytv-audio]').paused")
    assert queue_panel.is_hidden()
    assert page.evaluate("document.activeElement === document.querySelector('[data-audio-action=queue]')")

    queue_button.click()
    queue_panel.wait_for(state="visible")
    queue_panel.locator('[data-audio-queue-id="' + TRACKS[1]["id"] + '"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true] .audio-dock-title')?.textContent === '夜曲'")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.25 && !document.querySelector('audio[data-mytv-audio]').paused")
    page.wait_for_function("document.querySelector('[data-music-id=mu_22222222222222222222222222222222]').getAttribute('aria-current') === 'true'")
    assert queue_panel.is_hidden()
    print("PASS music queue panel lists tracks, switches queue items and restores focus")

    mute_button = dock.locator('[data-audio-action="mute"]')
    volume_toggle = dock.locator('[data-audio-action="volume-toggle"]')
    volume_wrap = dock.locator('.audio-dock-volume-wrap')
    volume_popover = dock.locator('[data-audio-volume-popover="true"]')
    volume_slider = dock.locator('[data-audio-action="volume"]')
    assert mute_button.is_hidden()
    assert volume_toggle.is_visible()
    assert volume_popover.is_hidden()
    assert page.locator('.audio-dock-volume-wrap > [data-audio-action="mute"]').count() == 0
    assert (volume_slider.get_attribute("aria-valuetext") or "").endswith("%")
    toggle_box = volume_toggle.bounding_box()
    assert toggle_box
    page.mouse.move(toggle_box["x"] + toggle_box["width"] / 2, toggle_box["y"] + toggle_box["height"] / 2)
    volume_popover.wait_for(state="visible")
    assert mute_button.is_visible()
    assert volume_slider.is_visible()
    slider_box = volume_slider.bounding_box()
    assert slider_box
    page.mouse.move(slider_box["x"] + slider_box["width"] / 2, slider_box["y"] + slider_box["height"] / 2, steps=10)
    assert volume_popover.is_visible(), "hover popover closed while crossing the trigger gap"
    before_hover_volume = float(volume_slider.input_value())
    page.mouse.down()
    page.mouse.move(slider_box["x"] + slider_box["width"] * 0.35, slider_box["y"] + slider_box["height"] / 2, steps=5)
    page.mouse.up()
    page.wait_for_timeout(100)
    assert float(volume_slider.input_value()) < before_hover_volume, before_hover_volume
    assert volume_popover.is_visible()
    page.keyboard.press("Escape")
    volume_popover.wait_for(state="hidden")
    page.mouse.move(12, 12)
    volume_wrap.hover()
    volume_popover.wait_for(state="visible")
    page.mouse.move(12, 12)
    volume_popover.wait_for(state="hidden")
    page.evaluate("document.activeElement?.blur()")
    volume_toggle.focus()
    volume_popover.wait_for(state="visible")
    volume_toggle.click()
    volume_popover.wait_for(state="visible")
    page.keyboard.press("Escape")
    volume_popover.wait_for(state="hidden")
    assert page.evaluate("document.activeElement === document.querySelector('[data-audio-action=volume-toggle]')")
    volume_toggle.click()
    volume_popover.wait_for(state="visible")
    volume_slider.focus()
    before_volume = float(volume_slider.input_value())
    page.keyboard.press("ArrowLeft")
    assert float(volume_slider.input_value()) < before_volume
    page.keyboard.press("Escape")
    volume_popover.wait_for(state="hidden")
    assert mute_button.is_hidden()
    volume_toggle.click()
    volume_popover.wait_for(state="visible")
    assert mute_button.is_visible()
    mute_button.click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true] [data-audio-action=mute]').getAttribute('aria-pressed') === 'true'")
    assert volume_slider.get_attribute("aria-valuetext") == "已静音"
    assert "已静音" in (volume_toggle.get_attribute("aria-label") or "")
    assert volume_toggle.inner_text().strip() == "🔇"
    mute_button.click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true] [data-audio-action=mute]').getAttribute('aria-pressed') === 'false'")
    assert (volume_slider.get_attribute("aria-valuetext") or "").endswith("%")
    assert "调节音量" in (volume_toggle.get_attribute("aria-label") or "")
    assert volume_toggle.inner_text().strip() == "🔊"
    page.keyboard.press("Escape")
    volume_popover.wait_for(state="hidden")
    print("PASS single volume trigger opens the popover; mute and slider stay inside")

    check_dock_text_and_popover_layout(page)
    check_short_viewport_panels(page)
    print("PASS long title/meta truncate without overflow and dock height stays stable at 320/390/1280")
    print("PASS queue and more panels stay mutually exclusive and inside short viewports")

    page.locator('[data-music-id="' + TRACKS[1]["id"] + '"] [data-music-action="audio-info"]').click()
    info_panel.wait_for(state="visible")
    page.locator('[data-music-audio-info-field="file-size"]').wait_for(state="visible")
    hls_file_size = page.locator('[data-music-audio-info-field="file-size"]').inner_text()
    assert "HLS 不提供文件大小" in hls_file_size, hls_file_size
    assert "0 B" not in hls_file_size, hls_file_size
    assert "HLS" in page.locator('[data-music-audio-info-field="format"]').inner_text()
    assert "128 kbps（估算）" in page.locator('[data-music-audio-info-field="bitrate"]').inner_text()
    hls_event = [e for e in events if e["type"] == "audio-info"][-1]
    assert hls_event["trackId"] == TRACKS[1]["id"], hls_event
    assert hls_event["quality"] == "128k", hls_event
    page.locator('[data-music-action="close-audio-info"]').click()
    page.locator('[data-music-audio-info-dialog]').wait_for(state="hidden")
    print("PASS HLS audio info does not fabricate file size")

    favorite = page.locator('[data-music-favorite="mu_22222222222222222222222222222222"]')
    favorite.click()
    page.wait_for_function("document.querySelector('[data-music-favorite=mu_22222222222222222222222222222222]').getAttribute('aria-pressed') === 'true'")
    assert favorite.inner_text() == "♥"
    assert "取消喜欢" in (favorite.get_attribute("aria-label") or "")
    page.locator('.music-tab[data-music-tab="home"]').click()
    page.locator('[data-music-home-section="continue"]').wait_for(state="visible")
    assert "夜曲" in page.locator('[data-music-home-section="continue"]').inner_text()
    assert page.locator('[data-music-home-section="recent"]').is_visible()
    assert page.locator('[data-music-home-section="favorites"]').is_visible()
    assert page.locator('[data-music-home-section="playlists"]').is_visible()
    page.locator('.music-tab[data-music-tab="favorites"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 1")
    assert "夜曲" in page.locator(".music-track").first.inner_text()
    page.locator('[data-music-favorite="mu_22222222222222222222222222222222"]').click()
    page.wait_for_function("document.querySelector('.music-empty')?.textContent.includes('还没有喜欢的歌曲')")
    page.locator('.music-tab[data-music-tab="recent"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length >= 1")
    assert "夜曲" in page.locator(".music-track").first.inner_text()
    no_sensitive_storage(page)
    print("PASS music favorites and recent listening via AudioLibrary")

    page.locator(".music-search-submit").click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    type_buttons = page.locator("[data-music-search-type]")
    assert type_buttons.count() == 4
    assert [type_buttons.nth(index).inner_text() for index in range(4)] == ["歌曲", "歌手", "专辑", "歌单"]
    assert page.locator('[data-music-search-type="music"]').get_attribute("aria-pressed") == "true"
    sort = page.locator("[data-music-sort]")
    assert sort.input_value() == "relevance"

    sort.select_option("duration_asc")
    page.wait_for_function("document.querySelector('.music-track')?.getAttribute('data-music-id') === 'mu_22222222222222222222222222222222'")
    sort.select_option("quality_desc")
    page.wait_for_function("document.querySelector('.music-track')?.getAttribute('data-music-id') === 'mu_11111111111111111111111111111111'")
    sort.select_option("relevance")
    page.wait_for_function("document.querySelector('.music-track')?.getAttribute('data-music-id') === 'mu_11111111111111111111111111111111'")
    print("PASS music result sorting by duration and quality")

    page.locator('[data-music-search-type="artist"]').click()
    artist_card = page.locator('[data-music-entity="me_artist_1"]')
    artist_card.wait_for(state="visible")
    artist_search = [e for e in events if e["type"] == "search"][-1]
    assert artist_search["searchType"] == "artist" and artist_search["q"] == "周杰伦", artist_search
    assert page.locator('[data-music-search-type="artist"]').get_attribute("aria-pressed") == "true"
    assert "周杰伦" in artist_card.inner_text()
    assert "华语流行歌手" in artist_card.inner_text()
    assert "30 首" in artist_card.inner_text()
    assert "酷我" in artist_card.inner_text()
    assert sort.input_value() == "name"
    assert artist_card.evaluate("el => el.querySelectorAll('button').length") == 0
    entity_like = page.locator('[data-music-entity-like="artist:me_artist_1"]')
    entity_add = page.locator('[data-music-entity-collection-add="artist:me_artist_1"]')
    assert entity_like.inner_text() == "♡"
    entity_like.click()
    page.wait_for_function("document.querySelector('[data-music-entity-like=\"artist:me_artist_1\"]').getAttribute('aria-pressed') === 'true'")
    assert entity_like.inner_text() == "♥"
    entity_add.click()
    entity_picker = page.locator('[data-music-collection-dialog] [role="dialog"]')
    entity_picker.wait_for(state="visible")
    assert entity_picker.get_attribute("data-music-collection-dialog-kind") == "entity"
    assert "歌手 · 周杰伦" in entity_picker.inner_text()
    page.locator('[data-music-collection-dialog-name]').fill("歌手收藏")
    page.locator('[data-music-collection-dialog-create]').click()
    page.locator('[data-music-collection-dialog]').wait_for(state="hidden")
    assert entity_add.get_attribute("aria-expanded") == "false"

    page.locator('.music-tab[data-music-tab="favorites"]').click()
    page.locator('[data-music-subtab="likes"][data-music-subtab-value="artist"]').click()
    page.locator('[data-music-entity="me_artist_1"]').wait_for(state="visible")
    assert page.locator('[data-music-entity-like="artist:me_artist_1"]').get_attribute("aria-pressed") == "true"
    assert page.locator('[data-music-subtab="likes"][data-music-subtab-value="artist"]').get_attribute("aria-selected") == "true"
    page.locator(".music-search-submit").click()
    page.locator('[data-music-entity="me_artist_1"]').wait_for(state="visible")

    page.locator('[data-music-search-type="album"]').click()
    album_card = page.locator('[data-music-entity="me_album_1"]')
    album_card.wait_for(state="visible")
    album_search = [e for e in events if e["type"] == "search"][-1]
    assert album_search["searchType"] == "album" and album_search["q"] == "周杰伦", album_search
    page.locator(".music-platform-select").select_option("kw")
    page.wait_for_function("!document.querySelector('.music-loading') && document.querySelector('[data-music-entity=\"me_album_1\"]')")
    album_platform = [e for e in events if e["type"] == "search"][-1]
    assert album_platform["searchType"] == "album" and album_platform["platform"] == "kw", album_platform
    page.locator(".music-platform-select").select_option("")
    page.wait_for_function("!document.querySelector('.music-loading') && document.querySelector('[data-music-entity=\"me_album_1\"]')")

    page.locator('[data-music-search-type="playlist"]').click()
    playlist_entity_card = page.locator('[data-music-entity="me_playlist_1"]')
    playlist_entity_card.wait_for(state="visible")
    playlist_search = [e for e in events if e["type"] == "search"][-1]
    assert playlist_search["searchType"] == "playlist" and playlist_search["q"] == "周杰伦", playlist_search
    assert "周杰伦精选" in playlist_entity_card.inner_text()
    assert "编辑" in playlist_entity_card.inner_text()
    assert "12 首" in playlist_entity_card.inner_text()
    sort.select_option("track_count_desc")
    assert sort.input_value() == "track_count_desc"
    print("PASS music artist/album/playlist search cards, type switch and platform filter")

    page.locator('[data-music-search-type="album"]').click()
    album_card = page.locator('[data-music-entity="me_album_1"]')
    album_card.wait_for(state="visible")
    album_card.click()
    entity_detail = page.locator('[data-music-entity-detail="me_album_1"]')
    entity_detail.wait_for(state="visible")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    entity_event = [e for e in events if e["type"] == "entity-detail"][-1]
    assert entity_event["id"] == "me_album_1" and entity_event["page"] == 1, entity_event
    entity_text = entity_detail.inner_text()
    assert "十一月的萧邦" in entity_text
    assert "第六张录音室专辑" in entity_text
    assert "2 首" in entity_text
    assert "酷我" in entity_text and "LX" in entity_text
    assert "专辑" in entity_text and "歌手：周杰伦" in entity_text
    assert page.locator('[data-music-entity-detail] .music-entity-banner-cover').count() == 1
    assert page.locator('[data-music-action="play-entity-all"]').is_visible()
    assert page.locator('[data-music-favorite="mu_11111111111111111111111111111111"]').is_visible()
    assert page.locator('[data-music-collection-add="mu_11111111111111111111111111111111"]').is_visible()

    plays_before = sum(1 for e in events if e["type"] == "play" and e.get("audioType") == "music")
    page.locator('[data-music-action="play-entity-all"]').click()
    page.wait_for_function("document.querySelector('[data-music-entity-detail] [data-music-id=\"mu_11111111111111111111111111111111\"]')?.getAttribute('aria-current') === 'true'")
    for _ in range(30):
        plays = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"]
        if len(plays) > plays_before and plays[-1].get("itemId") == "mu_11111111111111111111111111111111":
            break
        page.wait_for_timeout(100)
    entity_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert entity_play["itemId"] == "mu_11111111111111111111111111111111", entity_play
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.25 && !document.querySelector('audio[data-mytv-audio]').paused")
    plays_before = sum(1 for e in events if e["type"] == "play" and e.get("audioType") == "music")
    page.locator('[data-music-track="mu_22222222222222222222222222222222"]').click()
    page.wait_for_function("document.querySelector('[data-music-entity-detail] [data-music-id=\"mu_22222222222222222222222222222222\"]')?.getAttribute('aria-current') === 'true'")
    for _ in range(30):
        plays = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"]
        if len(plays) > plays_before and plays[-1].get("itemId") == "mu_22222222222222222222222222222222":
            break
        page.wait_for_timeout(100)
    entity_single = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert entity_single["itemId"] == "mu_22222222222222222222222222222222", entity_single

    search_count_before_back = sum(1 for e in events if e["type"] == "search")
    page.locator('[data-music-action="entity-back"]').click()
    page.locator('[data-music-entity="me_album_1"]').wait_for(state="visible")
    assert sum(1 for e in events if e["type"] == "search") == search_count_before_back
    assert page.locator(".music-search-input").input_value() == "周杰伦"
    assert page.locator('[data-music-search-type="album"]').get_attribute("aria-pressed") == "true"
    assert sort.input_value() == "track_count_desc"
    no_sensitive_storage(page)
    print("PASS entity detail, play all, single track playback and return to search state")

    page.locator('[data-music-search-type="music"]').click()
    page.wait_for_function("!document.querySelector('.music-loading') && document.querySelectorAll('.music-track').length === 2")
    assert page.locator('[data-music-search-type="music"]').get_attribute("aria-pressed") == "true"
    assert sort.input_value() == "relevance"
    assert page.locator(".music-platform-select").input_value() == ""

    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-track").count() == 2
    page.locator('[data-music-collection-add="mu_11111111111111111111111111111111"]').click()
    picker = page.locator('[data-music-collection-dialog] [role="dialog"]')
    picker.wait_for(state="visible")
    assert "加入收藏夹" in picker.inner_text()
    page.locator('[data-music-collection-dialog-name]').fill("通勤歌单")
    page.locator('[data-music-collection-dialog-create]').click()
    page.locator('[data-music-collection-dialog]').wait_for(state="hidden")
    assert page.locator('[data-music-collection-add="mu_11111111111111111111111111111111"]').get_attribute("aria-expanded") == "false"
    no_sensitive_storage(page)

    page.locator('[data-music-collection-add="mu_22222222222222222222222222222222"]').click()
    choice = page.locator('[data-music-collection-choice]').filter(has_text="通勤歌单")
    choice.wait_for(state="visible")
    choice.click()
    page.locator('[data-music-collection-dialog]').wait_for(state="hidden")

    page.locator('.music-tab[data-music-tab="collections"]').click()
    card = page.locator('[data-music-collection-id]').filter(has_text="通勤歌单")
    card.wait_for(state="visible")
    assert "2 首" in card.inner_text()
    card.locator('[data-music-collection-open]').click()
    detail = page.locator('[data-music-collection-detail]')
    detail.wait_for(state="visible")
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    assert "通勤歌单" in detail.inner_text()
    assert "2 首" in detail.inner_text()
    assert "起风了" in page.locator(".music-track").nth(0).inner_text()
    assert "夜曲" in page.locator(".music-track").nth(1).inner_text()
    tracks_event = [e for e in events if e["type"] == "tracks"][-1]
    assert tracks_event["ids"] == ["mu_11111111111111111111111111111111", "mu_22222222222222222222222222222222"], tracks_event
    page.locator('[data-music-action="play-collection"]').click()
    page.wait_for_function("document.querySelector('[data-music-id=mu_11111111111111111111111111111111]').getAttribute('aria-current') === 'true'")
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]').currentTime > 0.5 && !document.querySelector('audio[data-mytv-audio]').paused")
    for _ in range(30):
        if any(e["type"] == "play" and e.get("audioType") == "music" and e.get("itemId") == "mu_11111111111111111111111111111111" for e in events):
            break
        page.wait_for_timeout(100)
    collection_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert collection_play["itemId"] == "mu_11111111111111111111111111111111", collection_play
    page.locator('[data-music-subtab="collections"][data-music-subtab-value="music"]').click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    assert "跨收藏夹去重" in page.locator(".music-panel").inner_text()
    page.locator('[data-music-subtab="collections"][data-music-subtab-value="artist"]').click()
    page.locator('[data-music-entity="me_artist_1"]').wait_for(state="visible")
    assert page.locator('[data-music-subtab="collections"][data-music-subtab-value="artist"]').get_attribute("aria-selected") == "true"
    page.locator('[data-music-subtab="collections"][data-music-subtab-value="folders"]').click()
    page.locator('[data-music-collection-id]').filter(has_text="通勤歌单").wait_for(state="visible")
    no_sensitive_storage(page)
    print("PASS music collections create, add to existing, aggregate tabs, batch resolve and play all")

    page.locator('.music-tab[data-music-tab="playlists"]').click()
    playlist_card = page.locator('[data-music-playlist="pl_1"]')
    playlist_card.wait_for()
    assert "深夜电台" in playlist_card.inner_text()
    assert "2 首" in playlist_card.inner_text()
    playlist_card.click()
    page.wait_for_function("document.querySelectorAll('.music-track').length === 2")
    banner = page.locator(".music-playlist-banner")
    banner_text = banner.inner_text()
    assert "深夜电台" in banner_text
    assert "适合睡前的安静歌单" in banner_text
    assert "2 首" in banner_text and "更新于 2026-12-25" in banner_text, banner_text
    assert banner.locator("img.music-playlist-banner-cover").count() == 1
    page.locator('[data-music-track="mu_22222222222222222222222222222222"]').click()
    page.wait_for_function("document.querySelector('[data-music-id=mu_22222222222222222222222222222222]').getAttribute('aria-current') === 'true'")
    assert any(e["type"] == "playlist-detail" and e["id"] == "pl_1" for e in events)
    page.locator('[data-music-action="playlist-back"]').click()
    page.locator('[data-music-playlist="pl_1"]').wait_for()
    print("PASS shared playlist list, detail and in-playlist playback")

    page.locator(".music-search-submit").click()
    page.locator(".music-track").first.wait_for()
    stops_before_route = sum(1 for e in events if e["type"] == "stop")
    page.locator("#nav-radio").click()
    page.locator(".radio-app").wait_for()
    assert page.locator("#nav-radio").get_attribute("aria-current") == "page"
    assert page.locator("#nav-music").get_attribute("aria-current") is None
    page.wait_for_timeout(800)
    assert page.locator("audio[data-mytv-audio]").evaluate("a => !a.paused")
    assert sum(1 for e in events if e["type"] == "stop") == stops_before_route
    page.go_back()
    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-search-input").input_value() == "周杰伦"
    assert page.locator("#nav-music").get_attribute("aria-current") == "page"
    assert page.locator("audio[data-mytv-audio]").evaluate("a => !a.paused")
    print("PASS music playback survives route change and history restores search snapshot")

    page.set_viewport_size({"width": 390, "height": 844})
    page.reload()
    page.locator(".music-app").wait_for()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert page.locator(".music-search-input").is_visible()
    assert page.locator('.music-tab[data-music-tab="home"]').is_visible()
    assert page.locator('.music-tab[data-music-tab="playlists"]').is_visible()
    assert page.locator(".music-tabs").evaluate("el => getComputedStyle(el).overflowX") == "auto"
    page.locator(".music-search-input").fill("晴天")
    page.locator(".music-search-submit").click()
    page.locator(".music-track").first.wait_for()
    assert page.locator(".music-track").count() == 2
    assert page.locator(".music-app").get_attribute("data-music-tab") == "search"
    assert page.locator(".music-hero-copy").is_hidden()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert page.locator("[data-music-search-type]").count() == 4
    assert page.locator("[data-music-sort]").is_visible()
    page.locator('[data-music-search-type="artist"]').click()
    mobile_entity_card = page.locator('[data-music-entity="me_artist_1"]')
    mobile_entity_card.wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert mobile_entity_card.bounding_box()["width"] <= 390
    assert page.locator('[data-music-entity-like="artist:me_artist_1"]').is_visible()
    assert page.locator('[data-music-entity-collection-add="artist:me_artist_1"]').is_visible()
    mobile_entity_card.click()
    mobile_entity_detail = page.locator('[data-music-entity-detail="me_artist_1"]')
    mobile_entity_detail.wait_for(state="visible")
    mobile_entity_text = mobile_entity_detail.inner_text()
    assert "华语流行歌手" in mobile_entity_text and "30 首" in mobile_entity_text
    assert "酷我" in mobile_entity_text and "LX" in mobile_entity_text
    assert "歌手：周杰伦" in mobile_entity_text
    assert mobile_entity_detail.locator("img.music-entity-banner-cover").count() == 1
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert page.locator('[data-music-action="play-entity-all"]').is_visible()
    page.locator('[data-music-action="entity-back"]').click()
    page.locator('[data-music-search-type="music"]').click()
    page.wait_for_function("!document.querySelector('.music-loading') && document.querySelectorAll('.music-track').length === 2")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('[data-music-collection-add="mu_11111111111111111111111111111111"]').click()
    mobile_picker = page.locator('[data-music-collection-dialog] [role="dialog"]')
    mobile_picker.wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert mobile_picker.bounding_box()["width"] <= 390
    page.locator('[data-music-collection-dialog-close]').click()
    page.locator('[data-music-collection-dialog]').wait_for(state="hidden")
    page.locator('[data-music-id="' + TRACKS[0]["id"] + '"] [data-music-action="audio-info"]').click()
    mobile_info = page.locator('[data-music-audio-info-panel]')
    mobile_info.wait_for(state="visible")
    page.locator('[data-music-audio-info-field="format"]').wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert mobile_info.bounding_box()["width"] <= 390
    assert "MP3" in page.locator('[data-music-audio-info-field="format"]').inner_text()
    page.locator('[data-music-action="close-audio-info"]').click()
    page.locator('[data-music-audio-info-dialog]').wait_for(state="hidden")
    print("PASS mobile audio info dialog stays within 390px")
    page.locator('[data-music-track="mu_11111111111111111111111111111111"]').click()
    page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    dock = page.locator('[data-audio-dock="true"]')
    assert dock.get_attribute("data-audio-kind") == "music"
    assert page.locator('[data-audio-action="stop"]').is_hidden()
    assert page.locator('[data-audio-action="favorite"]').is_visible()
    assert dock.locator('.audio-dock-progress-wrap').is_visible()
    assert dock.locator('[data-audio-action="seek"]').is_visible()
    open_dock_more(page)
    assert page.locator('[data-audio-action="lyrics"]').is_visible()
    inline_mobile_lyric = dock.locator('[data-audio-lyric-line]')
    inline_mobile_lyric.wait_for(state="visible")
    inline_mobile_lyric.click()
    mobile_lyrics = page.locator('[data-music-lyrics-panel]')
    mobile_lyrics.wait_for(state="visible")
    page.locator('[data-music-lyric-line]').first.wait_for()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert mobile_lyrics.bounding_box()["width"] <= 390
    page.locator('[data-music-action="close-lyrics"]').click()
    mobile_lyrics.wait_for(state="hidden")
    page.locator('[data-audio-action="toggle-play"]').click()
    page.wait_for_function("document.querySelector('[data-audio-dock=true]').dataset.status === 'paused'")
    page.locator('.music-tab[data-music-tab="favorites"]').click()
    page.locator('[data-music-subtabs="likes"]').wait_for(state="visible")
    assert page.locator('[data-music-subtabs="likes"]').evaluate("el => getComputedStyle(el).overflowX") == "auto"
    page.locator('[data-music-subtab="likes"][data-music-subtab-value="artist"]').click()
    page.locator('[data-music-entity="me_artist_1"]').wait_for(state="visible")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    page.locator('.music-tab[data-music-tab="collections"]').click()
    page.locator('[data-music-subtab="collections"][data-music-subtab-value="music"]').click()
    page.wait_for_function("!document.querySelector('.music-loading') && document.querySelectorAll('.music-track').length >= 1")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    no_sensitive_storage(page)
    print("PASS mobile layout, search, playback and music dock without overflow")

    page.locator('.music-tab[data-music-tab="home"]').click()
    page.locator('[data-music-home-section="discover"]').wait_for(state="visible")
    plays_before_recommendation = sum(
        1 for e in events if e["type"] == "play" and e.get("audioType") == "music"
    )
    page.locator(
        '[data-music-home-section="discover"] [data-music-track="' + TRACKS[1]["id"] + '"]'
    ).click()
    for _ in range(30):
        plays = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"]
        if len(plays) > plays_before_recommendation and plays[-1].get("itemId") == TRACKS[1]["id"]:
            break
        page.wait_for_timeout(100)
    recommendation_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert recommendation_play["itemId"] == TRACKS[1]["id"], recommendation_play
    page.wait_for_function(
        "document.querySelector('[data-music-home-section=\"discover\"] [data-music-id=\"" + TRACKS[1]["id"] + "\"]')?.getAttribute('aria-current') === 'true'"
    )
    print("PASS home recommendation track playback")

    page.set_viewport_size({"width": 1280, "height": 900})
    page.locator('.music-tab[data-music-tab="home"]').click()
    page.locator('[data-music-home-section="for-you"]').wait_for(state="visible")
    page.locator(
        '[data-music-home-section="for-you"] [data-music-track="' + TRACKS[0]["id"] + '"]'
    ).click()
    page.wait_for_function(
        "document.querySelector('[data-audio-dock=true] .audio-dock-title')?.textContent === '起风了'"
    )
    page.locator("#nav-live").click()
    page.locator("#video-player").wait_for()
    inline_dock_lyric = page.locator('[data-audio-dock="true"] [data-audio-lyric-line]')
    inline_dock_lyric.wait_for(state="visible")
    assert inline_dock_lyric.get_attribute("aria-live") is None
    assert page.locator('[data-audio-dock="true"] [data-audio-action="lyrics"]').get_attribute("aria-pressed") == "false"
    inline_dock_lyric.click()
    page.wait_for_function("location.pathname === '/music'")
    page.locator('[data-music-lyrics-panel]').wait_for(state="visible")
    page.locator('[data-music-lyric-line]').first.wait_for()
    assert page.locator('[data-audio-action="lyrics"]').get_attribute("aria-pressed") == "true"
    page.locator('[data-music-action="close-lyrics"]').click()
    page.locator('[data-music-lyrics-panel]').wait_for(state="hidden")
    assert page.locator('[data-audio-action="lyrics"]').get_attribute("aria-pressed") == "false"
    print("PASS inline lyric line navigates from another page to /music and opens the lyric panel")

    page.close()

    def fresh_page():
        fresh = browser.new_page(service_workers="block")
        fresh.add_init_script("try { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true }); } catch {}")
        fresh.route("**/*", intercept)
        fresh.on("pageerror", lambda error: errors.append(error.stack))
        fresh.set_default_timeout(9000)
        return fresh

    home_state["mode"] = "data"
    discover_page = fresh_page()
    discover_start = len(events)
    discover_page.goto("http://localhost/music")
    discover_page.locator(".music-app").wait_for()
    discover_page.locator("[data-music-home-discover-entry]").wait_for(state="visible")
    assert discover_page.locator(".music-tabs [data-music-tab]").count() == 7
    assert "发现平台榜单 / 推荐歌单" in discover_page.locator("[data-music-home-discover-entry]").inner_text()

    for _ in range(30):
        prefetched = {
            event.get("platform")
            for event in events[discover_start:]
            if event["type"] in ("charts", "recommend-tags", "hot-search")
        }
        if prefetched == {"tx"} and len([
            event for event in events[discover_start:]
            if event["type"] in ("charts", "recommend-tags", "hot-search")
        ]) >= 3:
            break
        discover_page.wait_for_timeout(100)
    assert any(e["type"] == "charts" and e["platform"] == "tx" for e in events[discover_start:])
    assert any(e["type"] == "recommend-tags" and e["platform"] == "tx" for e in events[discover_start:])
    assert any(e["type"] == "hot-search" and e["platform"] == "tx" for e in events[discover_start:])
    assert not any(e["type"] == "search" for e in events[discover_start:])

    discover_page.locator("[data-music-home-discover-entry]").click()
    discover_page.locator('[data-music-discover]').wait_for(state="visible")
    assert discover_page.locator(".music-app").get_attribute("data-music-tab") == "discover"
    assert discover_page.locator('.music-tab[data-music-tab="discover"]').get_attribute("aria-selected") == "true"
    assert discover_page.locator('.music-tab[data-music-tab="discover"]').get_attribute("aria-current") == "page"
    platform_buttons = discover_page.locator("[data-music-discover-platform]")
    assert platform_buttons.count() == 6
    assert [platform_buttons.nth(i).inner_text() for i in range(6)] == [
        "QQ 音乐", "酷我", "网易云", "酷狗", "咪咕", "汽水音乐",
    ]
    assert discover_page.locator('[data-music-discover-platform="tx"]').get_attribute("aria-pressed") == "true"
    discover_page.locator('[data-music-discover-state="ready"]').wait_for(state="visible")
    assert discover_page.locator('[data-music-chart-group="热门榜"]').count() == 1
    assert discover_page.locator('[data-music-chart-group="风格榜"]').count() == 1
    assert "QQ 热歌榜" in discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').inner_text()
    assert "100 首曲目" in discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').inner_text()

    discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').click()
    chart_detail = discover_page.locator('[data-music-chart-detail="' + CHART_ID_TX + '"]')
    chart_detail.wait_for(state="visible")
    chart_detail_text = chart_detail.inner_text()
    assert "QQ 热歌榜" in chart_detail_text and "100 首曲目" in chart_detail_text
    assert "已展示前 2 首" in chart_detail.locator("[data-music-chart-truncated]").inner_text()
    assert any(
        e["type"] == "chart-detail" and e["id"] == CHART_ID_TX
        for e in events[discover_start:]
    )
    discover_page.locator('[data-music-action="play-chart-all"]').click()
    discover_page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    discover_page.wait_for_function(
        "document.querySelector('[data-music-id=\"" + TRACKS[0]["id"] + "\"]')?.getAttribute('aria-current') === 'true'"
    )
    play_events = [
        e for e in events[discover_start:] if e["type"] == "play" and e.get("audioType") == "music"
    ]
    assert play_events[-1]["itemId"] == TRACKS[0]["id"], play_events[-1]
    discover_page.locator('[data-music-track="' + TRACKS[1]["id"] + '"]').click()
    discover_page.wait_for_function(
        "document.querySelector('[data-music-id=\"" + TRACKS[1]["id"] + "\"]')?.getAttribute('aria-current') === 'true'"
    )
    play_events = [
        e for e in events[discover_start:] if e["type"] == "play" and e.get("audioType") == "music"
    ]
    assert play_events[-1]["itemId"] == TRACKS[1]["id"], play_events[-1]
    discover_page.locator('[data-music-action="discover-chart-back"]').click()
    discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').wait_for(state="visible")

    discover_page.locator('[data-music-discover-platform="kw"]').click()
    discover_page.locator('[data-music-chart="' + CHART_ID_KW + '"]').wait_for(state="visible")
    assert discover_page.locator('[data-music-discover-platform="kw"]').get_attribute("aria-pressed") == "true"
    assert "酷我热歌榜" in discover_page.locator('[data-music-chart="' + CHART_ID_KW + '"]').inner_text()
    discover_page.locator('[data-music-discover-platform="tx"]').click()
    discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').wait_for(state="visible")
    assert len([
        e for e in events[discover_start:] if e["type"] == "charts" and e["platform"] == "kw"
    ]) == 1
    assert len([
        e for e in events[discover_start:] if e["type"] == "charts" and e["platform"] == "tx"
    ]) == 1

    discover_page.locator(
        '[data-music-subtab="discover"][data-music-subtab-value="recommends"]'
    ).click()
    discover_page.locator('[data-music-recommend-tags-state="ready"]').wait_for(state="visible")
    assert discover_page.locator('[data-music-recommend-tag-group="pinned"]').count() == 1
    assert "精选推荐" in discover_page.locator('[data-music-discover-tag-id="pinned-hot"]').inner_text()
    assert "治愈" in discover_page.locator('[data-music-recommend-tag-group="心情"]').inner_text()
    discover_page.locator('[data-music-discover-tag-id="pinned-hot"]').click()
    discover_page.locator('[data-music-entity="me_sheet_1"]').wait_for(state="visible")
    sheet_events = [e for e in events[discover_start:] if e["type"] == "recommend-sheets"]
    assert sheet_events[-1]["platform"] == "tx" and sheet_events[-1]["page"] == 1, sheet_events[-1]
    assert sheet_events[-1]["tagId"] == "pinned-hot" and sheet_events[-1]["tagTitle"] == "精选推荐"
    discover_page.locator('[data-music-action="discover-recommend-more"]').click()
    discover_page.locator('[data-music-entity="me_sheet_2"]').wait_for(state="visible")
    sheet_events = [e for e in events[discover_start:] if e["type"] == "recommend-sheets"]
    assert sheet_events[-1]["page"] == 2, sheet_events[-1]
    assert discover_page.locator('[data-music-action="discover-recommend-more"]').count() == 0

    discover_page.locator('[data-music-entity="me_sheet_1"]').click()
    discover_page.locator('[data-music-entity-detail="me_sheet_1"]').wait_for(state="visible")
    assert "返回发现" in discover_page.locator('[data-music-action="entity-back"]').inner_text()
    discover_page.locator('[data-music-action="entity-back"]').click()
    discover_page.locator('[data-music-discover]').wait_for(state="visible")
    assert discover_page.locator('[data-music-discover-platform="tx"]').get_attribute("aria-pressed") == "true"
    assert discover_page.locator(
        '[data-music-subtab="discover"][data-music-subtab-value="recommends"]'
    ).get_attribute("aria-selected") == "true"
    assert discover_page.locator('[data-music-discover-tag-id="pinned-hot"]').get_attribute("aria-pressed") == "true"
    assert discover_page.locator('[data-music-entity="me_sheet_1"]').is_visible()

    discover_page.locator("#nav-radio").click()
    discover_page.locator(".radio-app").wait_for()
    discover_page.go_back()
    discover_page.locator(".music-app").wait_for()
    discover_page.locator('[data-music-discover]').wait_for(state="visible")
    assert discover_page.locator(".music-app").get_attribute("data-music-tab") == "discover"
    assert discover_page.locator('[data-music-discover-platform="tx"]').get_attribute("aria-pressed") == "true"
    assert discover_page.locator(
        '[data-music-subtab="discover"][data-music-subtab-value="recommends"]'
    ).get_attribute("aria-selected") == "true"
    assert discover_page.locator('[data-music-discover-tag-id="pinned-hot"]').get_attribute("aria-pressed") == "true"

    discover_page.locator(".music-search-input").fill("")
    discover_page.locator(".music-search-submit").click()
    discover_page.locator('[data-music-hot-search]').wait_for(state="visible")
    assert discover_page.locator(".music-app").get_attribute("data-music-tab") == "search"
    assert "QQ 音乐" in discover_page.locator("[data-music-hot-platform-label]").inner_text()
    discover_page.locator('[data-music-hot-word="周杰伦"]').wait_for(state="visible")
    discover_page.locator('[data-music-hot-word="周杰伦"]').click()
    discover_page.wait_for_function(
        "document.querySelector('.music-search-input').value === '周杰伦'"
        " && document.querySelectorAll('.music-track').length >= 1"
    )
    search_events = [e for e in events[discover_start:] if e["type"] == "search"]
    assert search_events[-1]["q"] == "周杰伦", search_events[-1]
    assert "热搜" in discover_page.locator("[data-music-hot-search]").inner_text()

    discover_page.set_viewport_size({"width": 390, "height": 844})
    assert discover_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert discover_page.locator(".music-tabs").evaluate("el => getComputedStyle(el).overflowX") == "auto"
    assert discover_page.locator('[data-music-hot-search]').is_visible()
    discover_page.locator('.music-tab[data-music-tab="discover"]').click()
    discover_page.locator('[data-music-discover]').wait_for(state="visible")
    assert discover_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert discover_page.locator("[data-music-discover-platforms]").evaluate("el => getComputedStyle(el).overflowX") == "auto"
    mobile_sheet = discover_page.locator('[data-music-entity="me_sheet_1"]')
    assert mobile_sheet.bounding_box()["width"] <= 390
    discover_page.locator(
        '[data-music-subtab="discover"][data-music-subtab-value="charts"]'
    ).click()
    discover_page.locator('[data-music-discover-state="ready"]').wait_for(state="visible")
    assert discover_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    mobile_chart = discover_page.locator('[data-music-chart="' + CHART_ID_TX + '"]')
    assert mobile_chart.bounding_box()["width"] <= 390
    discover_page.close()
    print("PASS discover prefetch, platforms, charts, playback, recommends paging/detail, restore, hot search and mobile")

    discovery_retry_state["charts_503_remaining"] = 1
    retry_page = fresh_page()
    retry_start = len(events)
    retry_page.goto("http://localhost/music")
    retry_page.locator(".music-app").wait_for()
    retry_page.locator("[data-music-home-discover-entry]").click()
    retry_page.locator('[data-music-discover-state="ready"]').wait_for(state="visible")
    retry_chart_events = [e for e in events[retry_start:] if e["type"] == "charts"]
    assert len(retry_chart_events) == 2, retry_chart_events
    assert all(e["refresh"] == "" for e in retry_chart_events), retry_chart_events
    assert "QQ 热歌榜" in retry_page.locator('[data-music-chart="' + CHART_ID_TX + '"]').inner_text()
    discovery_retry_state["charts_503_remaining"] = 0
    retry_page.close()
    print("PASS discovery 503 refreshing auto-retries without refresh=1 and renders charts")

    home_state["mode"] = "empty"
    empty_page = fresh_page()
    empty_page.goto("http://localhost/music")
    empty_page.locator(".music-app").wait_for()
    empty_page.locator('[data-music-home-welcome]').wait_for(state="visible")
    empty_page.locator('[data-music-home-empty="catalog"]').wait_for(state="visible")
    empty_welcome_text = empty_page.locator('[data-music-home-welcome]').inner_text()
    assert "欢迎来到 MyTV 音乐" in empty_welcome_text
    assert "曲库暂无歌曲或歌单" in empty_welcome_text, empty_welcome_text
    assert empty_page.locator('[data-music-home-section]').count() == 0
    empty_random = empty_page.locator('[data-music-action="random-play"]')
    assert empty_random.is_visible() and empty_random.is_disabled()
    empty_page.locator('[data-music-action="home-search"]').click()
    empty_page.wait_for_function("document.querySelector('.music-app').getAttribute('data-music-tab') === 'search'")
    assert empty_page.evaluate("document.activeElement === document.querySelector('.music-search-input')")
    empty_page.locator('.music-tab[data-music-tab="home"]').click()
    empty_page.locator('[data-music-home-welcome]').wait_for(state="visible")
    empty_page.set_viewport_size({"width": 390, "height": 844})
    assert empty_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert empty_page.locator('.music-home-actions').bounding_box()["width"] <= 390
    empty_page.close()
    print("PASS empty music home shows honest catalog empty state, focused search and disabled random play")

    home_state["mode"] = "new_user"
    new_page = fresh_page()
    new_page.goto("http://localhost/music")
    new_page.locator(".music-app").wait_for()
    new_page.locator('[data-music-home-welcome]').wait_for(state="visible")
    new_page.locator('[data-music-home-section="discover"]').wait_for(state="visible")
    new_page.locator('[data-music-home-section="top-liked"]').wait_for(state="visible")
    new_page.locator('[data-music-home-section="playlists"]').wait_for(state="visible")
    assert new_page.locator('[data-music-home-section="for-you"]').count() == 0
    new_welcome = new_page.locator('[data-music-home-welcome]')
    assert "还没有播放记录或喜欢" in new_welcome.inner_text()
    assert new_welcome.locator('[data-music-action="random-play"]').is_enabled()
    assert new_welcome.locator('[data-music-action="home-search"]').is_visible()

    new_chart = new_page.locator('[data-music-home-section="top-liked"]')
    ranks = new_chart.locator("[data-music-rank]")
    likes = new_chart.locator("[data-music-like-count]")
    assert [ranks.nth(i).inner_text() for i in range(2)] == ["第 1 名", "第 2 名"]
    assert [ranks.nth(i).get_attribute("data-music-rank") for i in range(2)] == ["1", "2"]
    assert [likes.nth(i).get_attribute("data-music-like-count") for i in range(2)] == ["12", "5"]
    chart_text = new_chart.inner_text()
    assert "全站喜欢榜" in chart_text and "12 人喜欢" in chart_text and "5 人喜欢" in chart_text
    assert "新歌速递" in new_page.locator('[data-music-home-section="discover"]').inner_text()
    assert new_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")

    plays_before_random = sum(
        1 for e in events if e["type"] == "play" and e.get("audioType") == "music"
    )
    new_welcome.locator('[data-music-action="random-play"]').click()
    new_page.wait_for_function("document.querySelector('[data-audio-dock=true]') !== null")
    new_page.wait_for_function(
        "document.querySelector('[data-audio-dock=true] [data-audio-action=play-mode]')?.getAttribute('data-play-mode') === 'shuffle'"
    )
    for _ in range(30):
        plays = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"]
        if len(plays) > plays_before_random:
            break
        new_page.wait_for_timeout(100)
    random_play = [e for e in events if e["type"] == "play" and e.get("audioType") == "music"][-1]
    assert random_play["itemId"] in {TRACKS[0]["id"], TRACKS[1]["id"]}, random_play

    new_dock = new_page.locator('[data-audio-dock="true"]')
    new_queue_button = new_dock.locator('[data-audio-action="queue"]')
    new_queue_panel = new_page.locator("#" + new_queue_button.get_attribute("aria-controls"))
    new_queue_button.click()
    new_queue_panel.wait_for(state="visible")
    queue_items = new_queue_panel.locator("[data-audio-queue-id]")
    assert queue_items.count() == 2
    queue_ids = [queue_items.nth(i).get_attribute("data-audio-queue-id") for i in range(2)]
    assert set(queue_ids) == {TRACKS[0]["id"], TRACKS[1]["id"]}, queue_ids
    assert len(queue_ids) == len(set(queue_ids))
    new_page.keyboard.press("Escape")
    new_queue_panel.wait_for(state="hidden")

    new_page.set_viewport_size({"width": 390, "height": 844})
    assert new_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert new_page.locator('.music-home-actions').bounding_box()["width"] <= 390
    new_page.close()
    home_state["mode"] = "data"
    print("PASS new-user home renders real discover/top-liked/playlist sections and deduped shuffle random play")

    progress_page = browser.new_page(service_workers="block")
    progress_page.add_init_script("try { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true }); } catch {}")
    progress_page.route("**/*", intercept)
    progress_page.on("pageerror", lambda error: errors.append(error.stack))
    progress_page.set_default_timeout(9000)
    progress_page.goto("http://localhost/music")
    progress_page.locator(".music-app").wait_for()
    progress_page.locator('[data-music-home-section="for-you"] [data-music-track="' + TRACKS[0]["id"] + '"]').click()
    progress_page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    progress_page.wait_for_function("document.querySelector('audio[data-mytv-audio]')?.currentTime > 0.5")
    progress_dock = progress_page.locator('[data-audio-dock="true"]')
    progress_expand = progress_dock.locator('[data-audio-action="expand"]')
    assert progress_expand.get_attribute("aria-expanded") == "false"
    assert progress_dock.locator(".audio-dock-progress-time").is_visible()
    progress_seek = progress_dock.locator('[data-audio-action="seek"]')
    assert progress_seek.is_visible()
    progress_box = progress_seek.bounding_box()
    assert progress_box and progress_box["width"] > 80
    before_progress = float(progress_seek.input_value())
    progress_page.mouse.move(progress_box["x"] + progress_box["width"] * 0.08, progress_box["y"] + progress_box["height"] / 2)
    progress_page.mouse.down()
    progress_page.mouse.move(progress_box["x"] + progress_box["width"] * 0.18, progress_box["y"] + progress_box["height"] / 2, steps=5)
    progress_page.mouse.up()
    progress_page.wait_for_timeout(200)
    assert float(progress_seek.input_value()) > before_progress + 5, (before_progress, progress_seek.input_value())
    assert progress_page.evaluate("document.querySelector('audio[data-mytv-audio]').currentTime > 5")
    assert progress_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    progress_lyric = progress_dock.locator('[data-audio-lyric-line]')
    progress_lyric.wait_for(state="visible")
    assert progress_expand.get_attribute("aria-expanded") == "false"
    progress_lyric.click()
    progress_lyrics_panel = progress_page.locator('[data-music-lyrics-panel]')
    progress_lyrics_panel.wait_for(state="visible")
    progress_page.locator('[data-music-action="close-lyrics"]').click()
    progress_lyrics_panel.wait_for(state="hidden")
    assert progress_page.evaluate(
        "document.activeElement === document.querySelector('[data-audio-lyric-line]')"
    )
    progress_page.close()
    print("PASS collapsed progress strip supports mouse drag and keeps current/total time visible")
    print("PASS collapsed inline lyric opens full lyrics and returns focus to the inline control")

    touch_context = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, service_workers="block")
    touch_page = touch_context.new_page()
    touch_page.add_init_script("try { Object.defineProperty(window, 'documentPictureInPicture', { value: undefined, configurable: true }); } catch {}")
    touch_page.route("**/*", intercept)
    touch_page.on("pageerror", lambda error: errors.append(error.stack))
    touch_page.set_default_timeout(9000)
    touch_page.goto("http://localhost/music")
    touch_page.locator(".music-app").wait_for()
    touch_page.locator('[data-music-home-section="for-you"] [data-music-track="' + TRACKS[0]["id"] + '"]').click()
    touch_page.locator('[data-audio-dock="true"]').wait_for(state="visible")
    touch_page.wait_for_function("document.querySelector('audio[data-mytv-audio]')?.currentTime > 0.5")
    touch_lyric = touch_page.locator('[data-audio-lyric-line]')
    touch_lyric.wait_for(state="visible")
    touch_lyric_box = touch_lyric.bounding_box()
    assert touch_lyric_box and touch_lyric_box["height"] <= 18, touch_lyric_box
    touch_page.touchscreen.tap(
        touch_lyric_box["x"] + touch_lyric_box["width"] / 2,
        touch_lyric_box["y"] - 8,
    )
    touch_lyrics_panel = touch_page.locator('[data-music-lyrics-panel]')
    touch_lyrics_panel.wait_for(state="visible")
    assert "起风了" in touch_lyrics_panel.inner_text()
    touch_page.locator('[data-music-action="close-lyrics"]').tap()
    touch_lyrics_panel.wait_for(state="hidden")
    touch_toggle = touch_page.locator('[data-audio-action="volume-toggle"]')
    touch_popover = touch_page.locator('[data-audio-volume-popover="true"]')
    assert touch_popover.is_hidden()
    touch_toggle.tap()
    touch_popover.wait_for(state="visible")
    assert touch_page.locator('[data-audio-action="volume"]').is_visible()
    touch_toggle.tap()
    touch_popover.wait_for(state="hidden")
    assert touch_page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    touch_page.close()
    touch_context.close()
    print("PASS touch lyric hit area opens full lyrics and touch volume control expands/collapses without overflow")

    assert not errors, errors
    browser.close()


if __name__ == "__main__":
    with sync_playwright() as engine:
        check_browser(engine)
