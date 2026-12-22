from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / 'public'
state = {
    'settings': {'historySync': False, 'progressSync': False, 'searchSync': False, 'metadataOptIn': False},
    'items': {'favorite': [], 'history': [], 'progress': [], 'search': []},
    'limits': {'favorite': 200, 'history': 200, 'progress': 500, 'search': 50},
}
space_posts = []
meta_posts = []

def snapshot():
    return {
        'settings': dict(state['settings']),
        'items': {k: list(v) for k, v in state['items'].items()},
        'limits': dict(state['limits']),
    }

def intercept(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != 'localhost':
        return route.abort()
    if path == '/api/me':
        return route.fulfill(json={'user': {'id': 'local', 'username': 'local'}, 'csrfToken': 'fixture'})
    if path == '/api/privacy':
        if request.method == 'POST':
            body = request.post_data_json
            action = body.get('action')
            if action == 'touch': return route.fulfill(json={'pinSet': True, 'unlocked': True, 'remainingMs': 900000})
            if action == 'lock': return route.fulfill(json={'pinSet': True, 'unlocked': False})
            if action == 'unlock': return route.fulfill(json={'pinSet': True, 'unlocked': True, 'remainingMs': 900000})
        return route.fulfill(json={'pinSet': True, 'unlocked': True, 'remainingMs': 900000})
    if path == '/api/vod/sources':
        return route.fulfill(json={'sources': [{'id': 's1', 'name': '隐私测试源', 'rating': 'adult', 'privateEnabled': True}]})
    if path == '/api/vod' and url.query.startswith('private=1') and 'id=s1-1' in url.query:
        return route.fulfill(json={'id': 's1-1', 'sourceId': 's1', 'name': '隐私浏览器影片', 'year': 2026, 'type': '电影', 'desc': '用于浏览器验证', 'episodes': ['第1集']})
    if path == '/api/vod' and url.query.startswith('private=1'):
        return route.fulfill(json={'categories': [{'id': '1', 'name': '分类'}], 'list': [{'id': 's1-1', 'name': '隐私浏览器影片', 'year': 2026, 'type': '电影'}], 'more': False})
    if path == '/api/play':
        return route.fulfill(json={'leaseId': 'lease-1', 'url': '/p/demo.m3u8', 'lineIndex': 0})
    if path == '/api/play/stop':
        return route.fulfill(json={'ok': True})
    if path == '/api/privacy/space' and request.method == 'GET':
        return route.fulfill(json=snapshot())
    if path == '/api/privacy/space' and request.method == 'POST':
        body = request.post_data_json
        space_posts.append(body)
        action = body.get('action')
        if action == 'updateSettings':
            for k, v in body.get('settings', {}).items():
                state['settings'][k] = bool(v)
            return route.fulfill(json=snapshot())
        if action == 'favorite':
            item = dict(body['item'], sourceName='隐私测试源', itemId=body['item']['sourceId'] + ':' + body['item']['id'], updatedAt=1)
            state['items']['favorite'] = [item]
            return route.fulfill(json={'ok': True, 'item': item})
        if action == 'clear':
            if body.get('scope') == 'all':
                state['settings'] = {k: False for k in state['settings']}
                state['items'] = {k: [] for k in state['items']}
            else:
                state['items'][body['scope']] = []
            return route.fulfill(json=snapshot())
        return route.fulfill(json={'ok': True})
    if path == '/api/privacy/space/meta' and request.method == 'POST':
        meta_posts.append(request.post_data_json)
        return route.fulfill(json={'enabled': True, 'matched': True, 'meta': {'title': '第三方影片资料', 'overview': '第三方简介', 'genres': ['剧情'], 'cast': [{'name': '演员甲', 'character': '角色乙'}]}})
    if path.startswith('/api/'):
        return route.fulfill(json={})
    if path.startswith('/p/demo'):
        path = '/examples/' + Path(path).name
    file = (root / ('index.html' if path == '/vod' else path.lstrip('/'))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    route.abort()

with sync_playwright() as engine:
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers='block')
    page.route('**/*', intercept)
    page.set_default_timeout(6000)
    page.goto('http://localhost/vod')
    page.locator('.vprivacy-entry').click()
    page.locator('.vprivate:visible').wait_for()
    assert page.locator('.vprivate-space-bar').is_visible()
    assert '同步默认关闭' in page.locator('.vprivate-space-bar').inner_text()

    page.get_by_role('button', name='设置', exact=True).click()
    page.get_by_label('历史记录跨端同步').wait_for()
    assert not page.get_by_label('历史记录跨端同步').is_checked()
    assert not page.get_by_label('第三方影片资料（TMDB）').is_checked()
    with page.expect_response(lambda r: r.url.endswith('/api/privacy/space') and r.request.method=='POST'):
        page.get_by_label('第三方影片资料（TMDB）').check()
    assert any(p.get('action') == 'updateSettings' and p.get('settings', {}).get('metadataOptIn') is True for p in space_posts)

    page.get_by_role('button', name='浏览', exact=True).click()
    page.locator('.vprivate-source select').select_option('s1')
    page.locator('.vprivate-card').first.click()
    page.locator('.vprivate-thirdparty:visible').wait_for()
    assert '第三方影片资料' in page.locator('.vprivate-thirdparty').inner_text()
    assert page.locator('.vprivate-thirdparty img').count() == 0
    assert meta_posts and meta_posts[-1] == {'sourceId': 's1', 'filmId': 's1-1'}

    page.get_by_role('button', name='☆ 收藏', exact=True).click()
    page.get_by_role('button', name='★ 已收藏', exact=True).wait_for()
    page.get_by_role('button', name='收藏', exact=True).click()
    page.get_by_text('隐私浏览器影片', exact=False).first.wait_for()
    assert page.locator('.vprivate-favorite-card').count() == 1

    page.locator('.vprivate-favorite-card').first.click()
    page.locator('video[data-remote-blocked="1"]').wait_for(state='attached')
    assert page.evaluate("() => { const v=document.querySelector('video[data-remote-blocked=\\\"1\\\"]'); return v.disableRemotePlayback && v.disablePictureInPicture && v.getAttribute('data-vod-id') === null; }")
    page.locator('.vprivate-episodes button').first.click()
    page.wait_for_function("document.querySelector('.vprivate video')?.currentTime>1.25")
    assert page.evaluate("!navigator.mediaSession?.metadata")
    assert page.evaluate("async()=> (await import('/assets/playback-baseline.js')).getPlaybackBaseline().startup.attempts") == 0
    assert not any(post.get('action','').startswith('record') for post in space_posts)
    page.locator('.vprivate-incognito-btn').click()
    assert page.locator('.vprivate-incognito-btn').get_attribute('aria-pressed') == 'true'
    posts_before = len(space_posts)
    page.get_by_role('button', name='★ 已收藏', exact=True).click()
    assert len(space_posts) == posts_before

    page.locator('.vprivacy-entry').click()
    page.wait_for_function("() => document.querySelector('#vprivacy-zone').hidden === true && document.querySelector('#vprivacy-zone').children.length === 0")
    assert page.locator('#vprivacy-zone video').count() == 0
    assert not any(k.startswith('mytv.privacy.') for k in page.evaluate("() => Object.keys(localStorage)"))
    print('PASS private space browser flow: defaults, opt-in metadata, favorite, incognito, lock isolation')
    browser.close()
