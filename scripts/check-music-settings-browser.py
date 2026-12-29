"""Offline Chromium QA for 0.16.6.1 music settings, compact rows and entity navigation.

Uses the fail-closed localhost route mock from check-music-browser.py. No real accounts,
plugins, media or remote services are contacted.
"""
import importlib.util
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright, expect

spec = importlib.util.spec_from_file_location('music_browser', Path(__file__).with_name('check-music-browser.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)

seed = {**base.TRACKS[0], 'title': 'MiXeD', 'artist': 'Fixture Artist', 'album': 'Fixture Album'}
tracks = [seed, {**seed, 'id': 'mu_' + '4'*32, 'trackId': 'fixture-case', 'title': 'mixed'}]
mg_track = {**seed, 'id': 'mu_' + 'a'*32, 'trackId': 'fixture-mg', 'platform': 'mg', 'title': 'MiXeD MG'}
alternates = [seed,
    {**seed, 'id': 'mu_'+'5'*32, 'trackId': 'fixture-match', 'platform': 'kw'},
    {**seed, 'id': 'mu_'+'6'*32, 'trackId': 'fixture-duration', 'platform': 'wy', 'album': '', 'durationMs': 270000},
    {**seed, 'id': 'mu_'+'7'*32, 'trackId': 'fixture-wrong-artist', 'artist': 'Other'},
    {**seed, 'id': 'mu_'+'8'*32, 'trackId': 'fixture-wrong-recording', 'album': 'Different', 'durationMs': 999000},
    {**seed, 'id': 'mu_'+'9'*32, 'trackId': 'fixture-wrong-title', 'title': 'Different'}]
requests = []

def mock(route):
    url = urlsplit(route.request.url)
    params = parse_qs(url.query)
    requests.append((url.path, params))
    if url.hostname == 'localhost' and url.path == '/api/music/search':
        q = params.get('q', [''])[0]
        platform = params.get('platform', [''])[0]
        search_type = params.get('type', ['music'])[0]
        if search_type != 'music':
            return route.fulfill(json={'items': base.ENTITIES, 'hasMore': False})
        if platform == 'mg':
            return route.fulfill(json={'items': [mg_track], 'hasMore': False})
        return route.fulfill(json={'items': alternates if q == 'MiXeD Fixture Artist' else tracks, 'hasMore': False})
    return base.intercept(route)

def open_settings(page):
    page.locator('[data-music-tab="settings"]').click()
    panel = page.locator('[data-music-settings-panel]')
    expect(panel).to_be_visible()
    return panel

def search(page, query):
    page.locator('.music-search-input').fill(query)
    page.locator('.music-search-submit').click()

def run(engine):
    browser = engine.chromium.launch()
    page = browser.new_page(service_workers='block')
    page.set_default_timeout(9000)
    page.route('**/*', mock)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto('http://localhost/music')
    page.locator('.music-app').wait_for()

    tabs = page.locator('.music-tabs [data-music-tab]')
    assert tabs.count() == 7
    assert tabs.all_inner_texts() == ['首页', '发现', '歌单', '喜欢', '收藏', '最近', '设置']
    search(page, 'MiXeD')
    expect(page.locator('.music-track')).to_have_count(2)
    row = page.locator('[data-music-id="' + seed['id'] + '"]')
    expect(row).to_be_visible()
    page.locator('[data-music-track="' + seed['id'] + '"]').click()
    page.wait_for_function("document.querySelector('audio[data-mytv-audio]')?.currentTime > 0.5")
    assert [e for e in base.events if e['type'] == 'play'][-1]['streamId'] == '320k'
    assert page.locator('[data-audio-action="settings"]').count() == 0
    assert page.locator('.music-settings-overlay').count() == 0
    expand = page.locator('[data-audio-action=expand]')
    assert expand.get_attribute('aria-expanded') == 'false'
    assert page.locator('[data-audio-action=stream]').is_hidden()
    expand.click()
    page.locator('[data-audio-action=stream]').wait_for(state='visible')
    page.locator('[data-audio-action=stream]').select_option('128k')
    page.wait_for_function("document.querySelector('[data-audio-action=stream]').value === '128k'")
    page.wait_for_timeout(150)
    assert [e for e in base.events if e['type'] == 'play'][-1]['streamId'] == '128k'
    page.locator('[data-audio-action=stream]').select_option('320k')
    page.wait_for_function("document.querySelector('[data-audio-action=stream]').value === '320k'")
    page.wait_for_timeout(150)
    assert [e for e in base.events if e['type'] == 'play'][-1]['streamId'] == '320k'
    expand.click()
    assert expand.get_attribute('aria-expanded') == 'false'
    print('PASS tabs, collapsed progress, no dock settings gear and explicit quality switching')

    panel = open_settings(page)
    for label, value in [('默认音质', 'high'), ('音质缺失时', 'higher'), ('播放失败时', 'pause')]:
        panel.get_by_label(label, exact=True).select_option(value)
    panel.locator('input[type=checkbox]').check()
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('settings overflow', width)
    stored = page.evaluate("JSON.parse(localStorage.getItem('mytv:music-preferences:v1'))")
    assert stored == dict(defaultQuality='high', missingQualityBehavior='higher', playbackFailureBehavior='pause', caseSensitiveSearch=True), stored
    page.reload()
    page.locator('.music-app').wait_for()
    panel = open_settings(page)
    expect(panel.get_by_label('默认音质', exact=True)).to_have_value('high')
    expect(panel.get_by_label('音质缺失时', exact=True)).to_have_value('higher')
    expect(panel.get_by_label('播放失败时', exact=True)).to_have_value('pause')
    expect(panel.locator('input[type=checkbox]')).to_be_checked()
    page.locator('.music-tab[data-music-tab="home"]').click()
    page.locator('.music-hero .music-search-input').fill('MiXeD')
    page.locator('.music-hero .music-search-submit').click()
    expect(page.locator('.music-track')).to_have_count(1)
    panel = open_settings(page)
    panel.locator('input[type=checkbox]').uncheck()
    page.locator('.music-tab[data-music-tab="home"]').click()
    page.locator('.music-hero .music-search-input').fill('MiXeD')
    page.locator('.music-hero .music-search-submit').click()
    expect(page.locator('.music-track')).to_have_count(2)
    print('PASS settings tab persistence/reload, case-sensitive filtering on/off and widths')

    page.set_viewport_size({'width': 1280, 'height': 900})
    row = page.locator('[data-music-id="' + seed['id'] + '"]')
    main = row.locator('.music-track-main')
    title_row = main.locator('[data-music-title-row]')
    meta = row.locator('.music-track-meta')
    source = row.locator('.music-track-source')
    duration = row.locator('.music-track-duration')
    actions = row.locator('.music-track-actions')
    buttons = actions.locator('button')
    assert buttons.count() == 4
    assert row.locator('.music-track-actions [data-music-track-entity]').count() == 0
    assert row.locator('.music-track-main [data-music-track-entity]').count() == 0
    assert row.locator('.music-track-main .music-platform-tag').count() == 0
    assert row.locator('.music-track-main .music-track-duration').count() == 0
    assert meta.locator('[data-music-track-entity]').count() == 2
    assert source.inner_text() == '汽水', source.inner_text()
    assert duration.inner_text() == '4:29', duration.inner_text()
    assert buttons.nth(0).get_attribute('data-music-queue-add') == seed['id']
    assert buttons.nth(1).get_attribute('data-music-favorite') == seed['id']
    assert buttons.nth(2).get_attribute('data-music-collection-add') == seed['id']
    assert buttons.nth(3).get_attribute('data-music-action') == 'audio-info'
    row_height = row.bounding_box()['height']
    assert row_height <= 70, row_height
    main_box = main.bounding_box()
    title_box = title_row.bounding_box()
    source_box = source.bounding_box()
    duration_box = duration.bounding_box()
    actions_box = actions.bounding_box()
    button_box = buttons.first.bounding_box()
    box_specs = [('title', title_box), ('source', source_box), ('duration', duration_box), ('actions', actions_box), ('button', button_box)]
    def center_y(box):
        return box['y'] + box['height'] / 2
    for name, box in box_specs:
        assert abs(box['height'] - main_box['height']) <= 0.75, (name, box, main_box)
        assert abs(center_y(box) - center_y(main_box)) <= 0.75, (name, box, main_box)
    assert buttons.evaluate_all('(els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().y * 10) / 10)).size') == 1
    row_meta_box = meta.bounding_box()
    assert abs(row_meta_box['x'] - title_box['x']) <= 1, (row_meta_box, title_box)
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        row_box = row.bounding_box()
        for name, selector in [('main', '.music-track-main'), ('meta', '.music-track-meta'), ('source', '.music-track-source'), ('duration', '.music-track-duration'), ('actions', '.music-track-actions')]:
            child_box = row.locator(selector).bounding_box()
            assert child_box['x'] >= row_box['x'] - 1 and child_box['x'] + child_box['width'] <= row_box['x'] + row_box['width'] + 1, (width, name, child_box, row_box)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('row overflow', width)
        assert buttons.evaluate_all('(els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().y * 10) / 10)).size') == 1, ('actions wrapped', width)
    page.set_viewport_size({'width': 1280, 'height': 900})
    play_events_before_meta = len([e for e in base.events if e['type'] == 'play'])
    meta.locator('[data-music-track-entity="artist"]').click()
    expect(page.locator('[data-music-search-type="artist"]')).to_have_attribute('aria-pressed', 'true')
    assert len([e for e in base.events if e['type'] == 'play']) == play_events_before_meta
    print('PASS compact row height, aligned 5-column row, queue-before-favorite and inline meta does not trigger playback')

    page.locator('[data-music-search-type="music"]').click()
    search(page, 'MiXeD')
    expect(page.locator('.music-track')).to_have_count(2)
    trigger = page.locator('[data-music-id="' + seed['id'] + '"] [data-music-action=audio-info]')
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

    page.locator('.music-platform-select').select_option('mg')
    search(page, 'MiXeD')
    expect(page.locator('.music-track')).to_have_count(1)
    mg_row = page.locator('[data-music-id="' + mg_track['id'] + '"]')
    artist = mg_row.locator('.music-track-meta [data-music-track-entity="artist"]')
    expect(artist).to_be_disabled()
    assert artist.inner_text() == mg_track['artist']
    assert '暂不可用' not in mg_row.locator('.music-track-meta').inner_text()
    before = len(requests)
    artist.evaluate('(el) => el.click()')
    page.wait_for_timeout(100)
    assert not any(path.startswith('/api/music/') for path, _ in requests[before:]), requests[before:]

    page.locator('.music-platform-select').select_option('kw')
    for kind in ['artist', 'album', 'playlist']:
        page.locator('[data-music-search-type="' + kind + '"]').click()
        page.wait_for_timeout(80)
        assert any(path == '/api/music/search' and q.get('type') == [kind] and q.get('platform') == ['kw'] for path, q in requests), kind
    for width in (320, 390, 1280):
        page.set_viewport_size({'width': width, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), ('search overflow', width)
    base.no_sensitive_storage(page)
    assert not errors, errors
    browser.close()
    print('PASS disabled inline entity text, kw entity searches, search widths and no page errors')

if __name__ == '__main__':
    with sync_playwright() as engine:
        run(engine)
