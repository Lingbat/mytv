"""Intercept every request. Exercise actual decoding, source fallback and manual routing."""
from pathlib import Path
from runpy import run_path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import sync_playwright
shared=run_path(str(Path(__file__).with_name('check-vod-browser.py')))
calls=[]
def handle(r):
    u=urlsplit(r.request.url)
    if u.path=='/api/live/sources':
        return r.fulfill(json=dict(defaultSourceId='a',sources=[dict(id=x,name=x) for x in 'abc']))
    if u.path=='/api/live/catalog':
        x=parse_qs(u.query)['sourceId'][0]
        if x=='c': return r.fulfill(status=503,json={})
        name='CCTV-1 综合' if x=='a' else 'CCTV1'
        return r.fulfill(json=dict(source=dict(id=x,name=x),channels=[dict(id=x+'1',name=name,title=name,group=x,lineCount=1)]))
    if u.path=='/api/play':
        body=r.request.post_data_json
        calls.append((body['channelId'],body['lineIndex']))
        if len(calls)==1:return r.fulfill(status=502,json={'error':'unavailable'})
        assert body.get('leaseId')=='fixture' or len(calls)==2
        return r.fulfill(json=dict(leaseId='fixture',kind='hls',url='/p/demo.m3u8',lineIndex=0,lineCount=1))
    shared['intercept'](r)
with sync_playwright() as pw:
    b=pw.chromium.launch()
    p=b.new_page(service_workers='block',viewport={'width':390,'height':844})
    p.set_default_timeout(9000)
    errors=[]
    p.on('pageerror',lambda e:errors.append(str(e)))
    p.route('**/*',handle)
    p.goto('http://localhost/live')
    p.locator('[data-action=play-channel]').click()
    p.wait_for_function("document.querySelector('#video-player').videoWidth===320")
    route=p.locator('#player-status-row select')
    assert calls==[('a1',0),('b1',0)] and route.input_value()=='1:0',calls
    def verify(label,reason):
        assert p.locator('#now-playing-line').inner_text()==label
        status=p.locator('#player-status').inner_text()
        assert label in status and reason in status,status
        assert route.locator('option:checked').inner_text()==label
    verify('b · 线路 2/2','已自动换源')
    assert not p.locator('#source-select').is_visible()
    route.select_option('0:0')
    p.wait_for_function("document.querySelector('#player-status').textContent.includes('正在播放') && document.querySelector('#video-player').videoWidth===320")
    verify('a · 线路 1/2','已手动切换')
    assert calls[-1]==('a1',0) and not errors,(calls,errors)
    assert route.evaluate('e=>e.getBoundingClientRect().right<=innerWidth')
    print('PASS',calls)
    b.close()
