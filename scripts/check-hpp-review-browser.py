"""Exercise a disposable Pages build, never a configured remote database."""
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WRANGLER = ROOT / "node_modules/.bin/wrangler"
src="""export const meta = {id:'local.check',name:'本地复核',protocol:1,version:'1.0.0',
  settings:[{key:'limit',label:'每页数量',type:'number',min:1,max:20,default:5}]};
const title = n => '每页'+n+'条';
export default hg => ({
  search:{async search(){return {items:[{id:'item',title:title(hg.settings.get('limit')),type:'movie'}],next:null};}},
  media:{async getDetail({id}){return {id,title:'测试',playlists:[]}}, async resolvePlayback(){return {streams:[]}}}
});"""

def check(base, setup_code):
    with sync_playwright() as engine:
        browser = engine.chromium.launch()
        ctx = browser.new_context(service_workers="block")
        api = ctx.request
        assert api.get(base+"/api/auth/setup-status").json()["setupRequired"]
        auth = api.post(base+"/api/auth/setup", data=dict(
            username="localtester", password=secrets.token_urlsafe(20), setupCode=setup_code))
        assert auth.ok
        admin = base+"/api/admin/hpp"
        page=ctx.new_page()
        errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.set_default_timeout(5000)
        page.route('https://**/*',lambda r:r.abort())
        page.route('**/api/vod?*',lambda r:r.fulfill(json=dict(list=[],more=False)))
        page.route('**/api/admin/hpp/preview',lambda r:r.fulfill(json={'code':src,'compatibility':{'admitted':False,'reviewRequired':True,'reason':'未分级','warnings':[],'meta':dict(id='local.check',name='本地复核',protocol=1,version='1.0.0')}}))
        def field(k):return page.locator('[data-hpp-field="'+k+'"]').first
        def button(k):return page.locator('[data-hpp-action="'+k+'"]').first
        try:
         page.goto(base+'/admin?tab=sources',wait_until='domcontentloaded')
         page.get_by_text('兼容性实验室 · 本机自检',exact=True).click()
         button('host-lab').click()
         page.get_by_text('本机自检通过',exact=False).wait_for()
         print("PASS host diagnostics via built Worker + mock upstream")
         field('url').fill('https://example.com/plugin.js')
         button('preview').click()
         field('review-rating').wait_for()
         assert button('install').is_disabled()
         field('review-rating').select_option('mixed')
         assert button('install').is_disabled()
         field('review-rating').select_option('general')
         assert button('install').is_disabled()
         field('confirmed-general').check()
         field('media-host').fill('video.example.com')
         with page.expect_response(lambda r:r.url==admin and r.request.method=='POST') as result:button('install').click()
         assert result.value.ok,result.value.status
         plugin=result.value.json()['plugin']
         assert not plugin['enabled']
         pid=plugin['id']
         with page.expect_response(lambda r:r.request.method=='PATCH' and r.url.startswith(admin)) as res:button('toggle').click()
         assert res.value.ok
         assert 'mature:false' in api.get(base+'/api/hpp/'+pid).json()['code']
         print('PASS admin ungraded → confirmed → installed disabled → enabled → approved runtime projection')
         page.goto(base+'/vod',wait_until='domcontentloaded')
         page.locator('button.vod-picker-select').click()
         page.get_by_role('button',name='本地复核',exact=True).click()
         def search(n):
          page.locator('.vsearch input').fill('检查')
          page.locator('.vsearch button').click()
          page.locator('.hpp-result-item strong',has_text='每页'+str(n)+'条').wait_for()
         search(5)
         page.locator('.hpp-options-summary').click()
         page.locator('[data-hpp-option-input=limit]').fill('9')
         page.locator('[data-hpp-option-action=save]').click()
         page.locator('.hpp-options:not([open])').wait_for()
         search(9)
         page.locator('.hpp-options-summary').click()
         page.locator('[data-hpp-option-action=reset]').click()
         page.locator('.hpp-options:not([open])').wait_for()
         search(5)
         assert not errors,errors
         print('PASS QuickJS expression factory + setting default 5 → local override 9 → reset 5')
        except Exception:
         print(errors,page.locator('body').inner_text()[-400:])
         raise
        finally:browser.close()

def main():
    with tempfile.TemporaryDirectory(prefix="mytv-admin-") as folder:
        tmp = Path(folder)
        shutil.copytree(ROOT / "dist/pages", tmp / "dist/pages")
        shutil.copytree(ROOT / "migrations", tmp / "migrations")
        shutil.copyfile(ROOT / "wrangler.beta.jsonc", tmp / "wrangler.jsonc")
        values = {key: secrets.token_urlsafe(36) for key in
                  ("SETUP_CODE", "SIGNING_SECRET", "ENCRYPTION_SECRET", "CONFIG_SECRET")}
        (tmp/".dev.vars").write_text("".join(f"{k}={v}\n" for k,v in values.items()))
        subprocess.run([WRANGLER, "d1", "migrations", "apply", "DB", "--local"],
                       cwd=tmp, check=True, stdout=subprocess.DEVNULL)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            port=sock.getsockname()[1]
        proc=subprocess.Popen([WRANGLER,"pages","dev","--ip","127.0.0.1","--port",str(port)],
                              cwd=tmp, start_new_session=True, stdout=subprocess.DEVNULL)
        try:
            for _ in range(120):
                if proc.poll() is not None:
                    raise RuntimeError("Local Pages process exited")
                try:
                    with socket.create_connection(("127.0.0.1",port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.2)
            else:
                raise TimeoutError("Local Pages did not start")
            check(f"http://127.0.0.1:{port}",values["SETUP_CODE"])
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid,signal.SIGTERM)
                proc.wait(timeout=10)

if __name__=="__main__":
    main()
