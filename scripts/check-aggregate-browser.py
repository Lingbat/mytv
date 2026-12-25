"""Account-scoped mixed search, using local fixtures and the built QuickJS Worker."""
from pathlib import Path
from runpy import run_path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import sync_playwright

local=run_path(str(Path(__file__).with_name("check-vod-browser.py")))
films=local["films"]
uid=films["id"]
sources=[dict(id="iq",name="普通测试",kind="vod",capabilities=dict(search=True),
              health=dict(score=92,attempts=5,wins=5,avgFirstFrameMs=500)),
         dict(films,id="hpp:"+uid,apiHost="",kind="hpp",capabilities=dict(search=True))]
calls=[]
errors=[]
fail=[]
held=[]
def intercept(route):
    u=urlsplit(route.request.url)
    if u.hostname!="localhost":
        return route.abort()
    if u.path=="/api/vod" and "id=iq-1" in u.query:
        return route.fulfill(json=dict(id="iq-1",name="大雄兔 / Big Buck Bunny",sourceId="iq",
            year="2008",type="short",episodes=["正片"],source="普通测试"))
    if u.path=="/api/v1/sources":
        return route.fulfill(json=dict(version=1,sources=sources))
    if u.path=="/api/hpp/"+uid:
        calls.append("hpp")
    if u.path=="/api/v1/sources/iq/search":
        calls.append("iq")
        if parse_qs(u.query).get("q")==["hold"]:
            held.append(route)
            return
        if fail:
            fail.pop()
            return route.fulfill(status=503,json=dict(error=dict(message="暂不可用")))
        return route.fulfill(json=dict(list=[dict(id="iq-1",name="大雄兔 / Big Buck Bunny",year="2008",type="short",
                      options=[dict(id="iq-1",source="普通测试")])],more=False))
    return local["intercept"](route)

with sync_playwright() as engine:
    browser=engine.chromium.launch()
    page=browser.new_page(service_workers="block",has_touch=True)
    page.route("**/*",intercept)
    page.on("pageerror",lambda error:errors.append(error.stack))
    page.set_default_timeout(7000)
    page.goto("http://localhost/vod")
    page.locator("button.vod-picker-select").wait_for()
    def search():
        page.locator('.vsearch input').fill("Bunny")
        page.locator('.vsearch button').click()
        page.locator('.aggregate-grid .vcard').first.wait_for()
        page.locator('.aggregate-toolbar button').first.wait_for(state="hidden")
    def config(enable):
        page.get_by_role("button",name="管理搜索范围").click()
        row=page.locator('.aggregate-settings-row[data-aggregate-source="hpp:'+uid+'"]')
        for field in ['consent','aggregateEnabled','favorite']:
            row.locator('input[data-aggregate-field="'+field+'"]').set_checked(enable)
        page.locator('[data-aggregate-action="save"]').click()
    try:
        search()
        assert calls==['iq'],calls
        page.locator(".vsearch input").fill("hold")
        page.locator(".vsearch button").click()
        page.get_by_role("button",name="停止搜索").wait_for()
        page.wait_for_timeout(150)
        assert held
        page.get_by_role("button",name="停止搜索").click()
        page.get_by_role("button",name="重试未完成来源").wait_for()
        held.pop().abort()
        config(True)
        search()
        assert calls.count("hpp")==1,calls
        page.get_by_text("2 个来源/插件",exact=True).wait_for()
        page.locator(".aggregate-grid .vcard").first.click()
        page.locator(".vbody .vintro").wait_for()
        assert page.locator("dialog.aggregate-choice").count()==0
        assert page.locator(".vsubs").count()==0
        assert "健康度 92/100" in page.locator(".vsource-list").inner_text()
        assert "Blender" not in page.evaluate("JSON.stringify(history.state)")
        page.get_by_role("button",name="Blender 开放电影",exact=True).click()
        page.locator(".hpp-detail:visible").wait_for()
        page.get_by_text("切换来源 · 2",exact=True).click()
        page.locator("dialog.aggregate-choice button",has_text="普通测试").click()
        page.locator(".vbody .vintro").wait_for()
        page.go_back()
        page.locator(".hpp-detail:visible").wait_for()
        checkpoint=len(calls)
        page.go_back()
        page.locator(".vbody .vintro").wait_for()
        page.go_back()
        page.get_by_text("2 个来源/插件",exact=True).wait_for()
        assert len(calls)==checkpoint,calls
        fail.append(True)
        search()
        n=calls.count("hpp")
        page.get_by_role("button",name="重试未完成来源").click()
        page.get_by_text("2 个来源/插件",exact=True).wait_for()
        assert calls.count("hpp")==n,calls
        page.locator("button.vod-picker-select").click()
        page.get_by_role("button",name="我的常用来源",exact=True).click()
        page.locator('.aggregate-toolbar').get_by_text("1 / 1",exact=False).wait_for()
        assert calls[-1]=="hpp"
        page.set_viewport_size(dict(width=390,height=844))
        page.get_by_role("button",name="管理搜索范围").click()
        page.locator('.aggregate-settings-row[data-aggregate-source="hpp:'+uid+'"] [data-aggregate-action=revoke]').click()
        page.locator(".vod-aggregate-settings").wait_for(state="hidden")
        n=calls.count("hpp")
        page.locator("button.vod-picker-select").click()
        page.get_by_role("button",name="全部来源",exact=True).first.click()
        search()
        assert calls.count("hpp")==n,calls
        page.locator(".vprivacy-entry").click()
        page.locator("dialog input.vprivacy-pin").fill("123456")
        page.get_by_role("button",name="解锁",exact=True).click()
        page.locator(".vprivate:visible").wait_for()
        assert page.locator(".aggregate-grid").count()==0
        assert page.locator(".vod-picker-manage").is_hidden()
        assert "Bunny" not in page.evaluate("JSON.stringify(history.state)")
        assert not errors,errors
        print("PASS mixed grouping, direct detail, unified source/plugin panel, HPP manual switch, back without replay, partial retry, favorites, revoke",calls)
    except Exception:
        print(calls,errors,page.locator("body").inner_text()[-640:])
        raise
    finally:browser.close()
