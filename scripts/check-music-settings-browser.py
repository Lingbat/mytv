"""Offline Chromium QA; reuse the fail-closed localhost route mock, no real accounts."""
import importlib.util
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright, expect

spec = importlib.util.spec_from_file_location('music_browser', Path(__file__).with_name('check-music-browser.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)

# Entirely synthetic metadata; no recordings or remote media are fetched.
seed = {**base.TRACKS[0], 'title': 'MiXeD', 'artist': 'Fixture Artist', 'album': 'Fixture Album'}
tracks = [seed, {**seed, 'id': 'mu_' + '4'*32, 'trackId': 'fixture-case', 'title': 'mixed'}]
alternates = [seed,
    {**seed, 'id': 'mu_'+'5'*32, 'trackId': 'fixture-match', 'platform': 'kw'},
    {**seed, 'id': 'mu_'+'6'*32, 'trackId': 'fixture-duration', 'platform': 'wy', 'album': '', 'durationMs': 270000},
    {**seed, 'id': 'mu_'+'7'*32, 'trackId': 'fixture-wrong-artist', 'artist': 'Other'},
    {**seed, 'id': 'mu_'+'8'*32, 'trackId': 'fixture-wrong-recording', 'album': 'Different', 'durationMs': 999000},
    {**seed, 'id': 'mu_'+'9'*32, 'trackId': 'fixture-wrong-title', 'title': 'Different'}]
requests = []

def mock(route):
    url = urlsplit(route.request.url)
    requests.append((url.path, parse_qs(url.query)))
    if url.hostname == 'localhost' and url.path == '/api/music/search':
        q = parse_qs(url.query).get('q', [''])[0]
        return route.fulfill(json={'items': alternates if q == 'MiXeD Fixture Artist' else tracks, 'hasMore': False})
    return base.intercept(route)


def run(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers='block')
    page.set_default_timeout(9000)
    page.route('**/*', mock)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto('http://localhost/music')
    page.locator('.music-search-input').fill('MiXeD')
    page.locator('.music-search-submit').click()
    expect(page.locator('.music-track')).to_have_count(2)
    page.locator('[data-music-track="'+seed['id']+'"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]')?.currentTime > 0.5")
    assert [e for e in base.events if e['type'] == 'play'][-1]['streamId'] == '320k'
    page.locator('[data-audio-action=stream]').select_option('320k')
    page.wait_for_function("document.querySelector('[data-audio-action=stream]').value === '320k'")
    page.wait_for_timeout(200)
    assert [e for e in base.events if e['type'] == 'play'][-1]['streamId'] == '320k'
    print('PASS search, playback progress, default 320k and explicit 320k /api/play')

    settings = page.locator('[data-audio-action=settings]')
    settings.click()
    panel = page.locator('.music-settings-panel')
    expect(panel).to_be_visible()
    for label, value in [('默认音质', 'high'), ('音质缺失时', 'higher'), ('播放失败时', 'pause')]:
        panel.get_by_label(label, exact=True).select_option(value)
    panel.locator('input[type=checkbox]').check()
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('settings overflow', width)
    page.keyboard.press('Escape')
    expect(panel).to_be_hidden()
    expect(settings).to_be_focused()
    expect(page.locator('.music-track')).to_have_count(1)
    page.reload()
    # Playback is deliberately restarted after reload to expose the dock entry.
    page.locator('[data-music-action=audio-info]').first.wait_for()
    stored = page.evaluate("JSON.parse(localStorage.getItem('mytv:music-preferences:v1'))")
    assert stored == dict(defaultQuality='high', missingQualityBehavior='higher', playbackFailureBehavior='pause', caseSensitiveSearch=True), stored
    page.locator('.music-search-input').fill('MiXeD')
    page.locator('.music-search-submit').click()
    expect(page.locator('.music-track')).to_have_count(1)
    page.locator('[data-music-track="'+seed['id']+'"]').click()
    settings.click()
    expect(panel.get_by_label('默认音质', exact=True)).to_have_value('high')
    expect(panel.get_by_label('音质缺失时', exact=True)).to_have_value('higher')
    expect(panel.get_by_label('播放失败时', exact=True)).to_have_value('pause')
    expect(panel.locator('input[type=checkbox]')).to_be_checked()
    panel.locator('input[type=checkbox]').uncheck()
    expect(page.locator('.music-track')).to_have_count(2)
    panel.get_by_role('button', name='关闭音乐设置').click()
    expect(panel).to_be_hidden()
    print('PASS dock settings, four preferences persisted/reloaded, case-sensitive filtering on/off, widths')

    trigger = page.locator('[data-music-id="'+seed['id']+'"] [data-music-action=audio-info]')
    trigger.click()
    detail = page.locator('[data-music-audio-info-panel]')
    expect(detail).to_be_visible()
    detail.locator('[data-music-action=find-other-sources]').click()
    expect(detail.locator('.music-other-source')).to_have_count(2)
    focusable = detail.locator('button:visible:enabled, select:visible:enabled, [tabindex="0"]:visible')
    focusable.last.focus()
    page.keyboard.press('Tab')
    expect(focusable.first).to_be_focused()
    page.keyboard.press('Shift+Tab')
    expect(focusable.last).to_be_focused()
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('detail overflow', width)
    page.keyboard.press('Escape')
    expect(detail).to_be_hidden()
    expect(trigger).to_be_focused()
    print('PASS strong recording matches only, detail focus loop/Escape return and widths')

    for platform, disabled in [('mg', ['artist']), ('tx', ['artist', 'album']), ('maoerfm', ['artist', 'playlist']), ('kw', []), ('qishui', [])]:
        page.locator('.music-platform-select').select_option(platform)
        expect(page.locator('[data-music-search-type=music]')).to_have_attribute('aria-pressed', 'true')
        for kind in ['artist', 'album', 'playlist']:
            button = page.locator('[data-music-search-type='+kind+']')
            if kind in disabled:
                expect(button).to_be_disabled()
                before = len(requests)
                button.evaluate('(el) => el.click()')
                page.wait_for_timeout(100)
                assert not any(path.startswith('/api/music/') for path, _ in requests[before:]), (platform, kind, requests[before:])
            else:
                expect(button).to_be_enabled()
        if not disabled:
            for kind in ['artist', 'album', 'playlist']:
                before = len(requests)
                page.locator('[data-music-search-type='+kind+']').click()
                page.wait_for_timeout(100)
                assert any(path == '/api/music/search' and query.get('type') == [kind] and query.get('platform') == [platform] for path, query in requests[before:]), (platform, kind)
            page.locator('[data-music-search-type=music]').click()
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('search overflow', width)
    base.no_sensitive_storage(page)
    assert not errors, errors
    browser.close()
    print('PASS disabled capability buttons send no request; kw/qishui entity searches, search widths; no page errors')

if __name__ == '__main__':
    with sync_playwright() as engine:
        run(engine)
