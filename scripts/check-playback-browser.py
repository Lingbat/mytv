"""Local two-line two-episode HPP fixture, no network or real accounts."""
from pathlib import Path
from runpy import run_path
from time import monotonic
from playwright.sync_api import sync_playwright

shared = run_path(str(Path(__file__).with_name("check-vod-browser.py")))
grants = shared["grants"]
plugin = shared["plugin"]
payload = shared["fixtures"]["/api/hpp/"+plugin["id"]]
payload["code"] = payload["code"].replace(
    'playlists: [{ id: "main", label: "标准线路", episodes: [{ id: "ep1", index: 1, title: "四秒测试片段" }] }],',
    '''playlists: ["main","other"].map(id=>({id,label:id,episodes:[1,2].map(index=>({
      id:id+"-"+index, index, episodeNumber:index, title:"第"+index+"集"
    }))})),''').replace(
    'return { streams: [{ url: "https://mytv-beta.pages.dev/examples/demo.m3u8", format: "hls", label: "320 × 180" }] };',
    '''return {streams:["A","B"].map(label=>({url:"https://mytv-beta.pages.dev/examples/demo.m3u8?track="+label,format:"hls",label}))};''')
assert 'track=' in payload['code'] and 'other' in payload['code']
with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(service_workers="block")
    page.set_default_timeout(8000)
    errors = []
    page.on('pageerror', lambda e: errors.append(e.stack))
    page.route("**/*", shared["intercept"])
    page.goto("http://localhost/vod")
    page.locator("button.vod-picker-select").click()
    page.get_by_role("button", name="测试插件",exact=True).click()
    page.locator(".vsearch input").fill("测试")
    page.locator(".vsearch button").click()
    page.locator(".hpp-result-item").first.click()
    episode = page.locator('[data-hpp-action=episode]')
    episode.first.wait_for()
    start = monotonic()
    episode.first.click()
    video = page.locator('#hpp-vod-player video')
    def decoded(minimum):
        page.wait_for_function("""t=>{const v=document.querySelector('#hpp-vod-player video');
           return v && v.videoWidth===320 && v.readyState>=2 && v.currentTime>=t}""",arg=minimum)
    decoded(0.03)
    print("First decoded frame observed within", round(1000*(monotonic()-start)), "ms")
    decoded(0.8)
    for action,index in [('quality',1),('line',1),('retry',0)]:
        before=video.evaluate('v=>{v.pause();return v.currentTime}')
        count=len(grants)
        old=video.element_handle()
        page.locator('[data-hpp-player-action='+action+']').nth(index).click()
        old.wait_for_element_state("hidden")
        decoded(0.01)
        after=video.evaluate("v=>v.currentTime")
        assert before-0.18<=after<before+0.9, (action,before,after)
        assert len(grants)==count+1, (action,grants)
        print(action, round(before,2), '→', round(after,2))
    count=len(grants)
    page.locator('[data-hpp-action=episode][aria-pressed=true][data-hpp-index="1"]').wait_for()
    decoded(0.1)
    assert len(grants)==count+1
    page.wait_for_function("document.querySelector('#hpp-vod-player video')?.ended")
    page.wait_for_timeout(300)
    assert len(grants)==count+1 and not errors,(grants,errors)
    print('PASS next episode once; final episode stopped; grants:',len(grants))
    page.goto("http://localhost/vod")
    page.route("**/api/vod?id=*",lambda r:r.fulfill(json=dict(
        id="iq-1",name="普通影片1-1",year="2025",type="电影",source="普通测试",
        sourceId="iq",episodes=["第1集","第2集"],options=[dict(id="iq-1",source="普通测试")])) )
    page.locator("button.vod-picker-select").click()
    page.get_by_role("button",name="普通测试",exact=True).click()
    page.locator(".vbody .vcard").first.click()
    page.route("**/api/play",lambda r:r.fulfill(status=503,json={
        "error":{"code":"source_unavailable","message":"模拟上游暂不可用"}}),times=1)
    page.locator(".vepisodes button").first.click()
    page.get_by_role("button",name="重试本集").click()
    page.wait_for_function("document.querySelector('.vstage video')?.currentTime>0.6")
    page.wait_for_function("document.querySelector('.vstage video')?.dataset.episode==='1'")
    page.wait_for_function("document.querySelector('.vstage video')?.currentTime>0.5")
    assert not errors,errors
    print('PASS ordinary VOD failed grant → retry → episode 2')
    browser.close()
