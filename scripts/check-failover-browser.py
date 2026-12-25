"""Real Chromium decoding with local media and simulated upstream failure."""
from runpy import run_path
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

shared = run_path(str(Path(__file__).with_name('check-vod-browser.py')))
options = [dict(id='iq-1', source='主源'), dict(id='yt-2', source='备用')]
shared['fixtures']['/api/vod/sources']['sources'].append(dict(id='yt', name='备用', builtin=True))
def film(i):
    return dict(**options[i], sourceId=options[i]['id'][:2], name='本地电影', year='2026',
                type='电影', episodes=['正片'], options=options)

def route(r):
    u = urlsplit(r.request.url)
    if u.path == '/api/vod':
        return r.fulfill(json=film(0) if 'id=iq-1' in u.query else dict(list=[film(0)], categories=[], more=False))
    if u.path == '/api/v1/sources/yt/detail':
        return r.fulfill(json=film(1))
    if u.path == '/api/play':
        body = r.request.post_data_json
        source = body['channelId'][4:]
        if source == 'yt-2':
            assert body['leaseId'] == 'local'
        return r.fulfill(json=dict(url=f'/p/{source}/demo.m3u8', leaseId='local', kind='hls', lineIndex=0))
    if u.path.startswith('/p/'):
        hits.append(u.path)
        if u.path == "/p/iq-1/demo1.ts":
            if u.path in hits[:-1]:
                return r.fulfill(status=404)
            pending.append(r)
            return
        return r.fulfill(path=shared['root']/'examples'/Path(u.path).name)
    shared['intercept'](r)

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    for enabled in [True, False]:
        pending, hits = [], []
        page = browser.new_page(service_workers='block')
        page.set_default_timeout(18000)
        page.on('pageerror', lambda e: print(e.stack))
        page.route('**/*', route)
        page.goto('http://localhost/vod')
        page.locator('.vcard').first.click()
        page.locator('.vepisodes button').first.click()
        video = page.locator('.vstage video')
        try:
            page.wait_for_function("document.querySelector('.vstage video')?.currentTime > 0.6")
            assert page.locator('.vsubs').count() == 0
            auto = page.locator('.vrecovery input')
            assert auto.is_checked()
            if not enabled:
                auto.uncheck()
            pending.pop().fulfill(status=404)
            if enabled:
                page.wait_for_function("document.querySelector('.vstage')?.innerText.includes('已自动换源') && document.querySelector('.vstage video').currentTime > 2.3")
                assert hits.count('/p/yt-2/demo1.ts') == 1
            else:
                page.get_by_text('重试本集', exact=True).first.wait_for()
                assert not any('yt-2' in x for x in hits)
            print(enabled, hits)
        except Exception:
            print(hits, page.locator('body').inner_text()[-500:])
            raise
        page.close()
    browser.close()
