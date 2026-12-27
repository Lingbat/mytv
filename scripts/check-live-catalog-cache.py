"""Local-only live catalog cache regression. Run with CHROMIUM_PATH=/tmp/chromium.

Use --baseline to report the original redundant requests; default checks the fix.
Every request is intercepted; no network, accounts, or real media are used.
"""
import os
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright

root = Path(os.environ.get('PUBLIC_ROOT', Path(__file__).resolve().parents[1] / 'public')).resolve()
baseline = '--baseline' in sys.argv
state = {'user': 'alice', 'version': 'v1', 'calls': [], 'unexpected': [], 'loading': []}


def auth():
    return {'user': {'id': state['user'], 'username': state['user']}, 'csrfToken': 'fixture', 'expiresAt': 4102444800000}


def handle(route):
    request = route.request
    url = urlsplit(request.url)
    path = url.path
    if url.hostname != 'localhost':
        state['unexpected'].append(request.url)
        return route.abort()
    if path == '/api/me':
        return route.fulfill(json=auth())
    if path == '/api/auth/logout':
        return route.fulfill(json={})
    if path == '/api/auth/login':
        state['user'] = request.post_data_json['username']
        return route.fulfill(json=auth())
    if path == '/api/live/sources':
        return route.fulfill(json={'defaultSourceId': 'a', 'sources': [
            {'id': 'a', 'name': '本地源A', 'channelCount': 1, 'versionId': state['version']},
            {'id': 'b', 'name': '本地源B', 'channelCount': 1, 'versionId': 'b1'}]})
    if path == '/api/live/catalog':
        query = parse_qs(url.query)
        assert query in ({'sourceId': ['a']}, {'sourceId': ['b']})
        source = query['sourceId'][0]
        version = state['version'] if source == 'a' else 'b1'
        label = state['user'] + '-' + version
        state['calls'].append((state['user'], source, version))
        return route.fulfill(json={'source': {'id': source, 'name': '本地源' + source, 'versionId': version},
            'channels': [{'id': label, 'name': label, 'title': label, 'group': '测试', 'lineCount': 1}]})
    if path in ('/api/auth/setup-status', '/api/sync', '/api/preferences', '/api/epg', '/api/privacy', '/api/vod/sources', '/api/hpp', '/api/vod', '/api/hghub/providers', '/api/hghub/library', '/api/v1/sources'):
        return route.fulfill(json={})
    if path.startswith('/api/'):
        state['unexpected'].append(request.method + ' ' + path)
        return route.fulfill(status=404, json={'error': 'unmocked API'})
    file = (root / ('index.html' if path in ('/live', '/vod', '/login') else path.lstrip('/'))).resolve()
    if file.is_relative_to(root) and file.is_file():
        return route.fulfill(path=file)
    state['unexpected'].append(request.url)
    route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None)
    page = browser.new_page(service_workers='block', viewport={'width': 1280, 'height': 800})
    page.add_init_script('''(() => {
      const original = Date.now;
      window.__clockOffset = 0;
      Date.now = () => original() + window.__clockOffset;
    })()''')
    page.set_default_timeout(10000)
    page.route('**/*', handle)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def ready(label):
        page.get_by_text(label, exact=True).first.wait_for()
        page.get_by_text(state['user'] + '-b1', exact=True).first.wait_for()
        assert not page.get_by_text('正在载入频道目录…', exact=True).is_visible()
        page.wait_for_timeout(300)

    def check_delta(label, before, expected):
        actual = len(state['calls']) - before
        print(f'{label}: catalog requests={actual}')
        if not baseline:
            assert actual == expected, (label, actual, expected, state['calls'])

    page.goto('http://localhost/live')
    ready('alice-v1')
    check_delta('initial', 0, 2)
    before = len(state['calls'])
    page.locator('#nav-vod').click()
    page.evaluate('''() => { window.__loadingSeen = []; new MutationObserver(records => {
      for (const r of records) for (const node of r.addedNodes) {
        if (node.nodeType === 1 && /正在载入(?:直播源|频道目录)/.test(node.textContent))
          window.__loadingSeen.push(node.textContent.slice(0, 120));
      }
    }).observe(document.body, {childList:true, subtree:true}); }''')
    page.locator('#nav-live').click()
    ready('alice-v1')
    loading = page.evaluate('window.__loadingSeen')
    print('round trip loading states:', loading)
    if not baseline:
        assert not loading, loading
    check_delta('navigation round trip', before, 0)
    before = len(state['calls'])
    page.reload()
    ready('alice-v1')
    check_delta('reload', before, 0)
    before = len(state['calls'])
    page.locator('#live-refresh-btn').click()
    ready('alice-v1')
    check_delta('explicit refresh', before, 2)
    state['version'] = 'v2'
    page.evaluate('window.__clockOffset = 121000')
    before = len(state['calls'])
    page.locator('#nav-vod').click()
    page.locator('#nav-live').click()
    ready('alice-v2')
    check_delta('version change after sources expire', before, 1)
    if not baseline:
        assert state['calls'][before:] == [('alice', 'a', 'v2')], state['calls'][before:]
    before = len(state['calls'])
    page.locator('#live-refresh-btn').click()
    ready('alice-v2')
    check_delta('version change and explicit refresh', before, 2)
    before = len(state['calls'])
    page.locator('#logout-btn').click()
    page.locator('#login-username').fill('bob')
    page.locator('#login-password').fill('fixture')
    page.locator('#login-form').evaluate('(form) => form.requestSubmit()')
    ready('bob-v2')
    check_delta('account change', before, 2)
    assert not errors, errors
    assert not state['unexpected'], state['unexpected']
    print('PASS' if not baseline else 'BASELINE', state['calls'])
    browser.close()
