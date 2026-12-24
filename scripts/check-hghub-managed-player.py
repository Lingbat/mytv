"""Offline browser integration check for HGhub managed iframe playback."""
import argparse
import json
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PANEL = ROOT / "public/assets/hghub-panel.js"
TICKET = "fixture_ticket_1234567"
MEDIA_FILE = "fixture-managed-player.mp4"
ORIGIN = "http://127.0.0.1"
UPSTREAM_ORIGIN = "https://upstream-fixture.example.com"

HTML = """<!doctype html>
<meta charset="utf-8">
<title>HGhub managed player fixture</title>
<link rel="stylesheet" href="/assets/hghub-panel.css">
<section class="hghub-stage" id="stage"></section>
<button id="choose" disabled>选择测试来源</button>
<main id="root"></main><div style="height:250vh"></div>
<script type="module" src="/test-harness.js"></script>
"""

HARNESS = r"""import { mountHgHubPanel } from '/assets/hghub-panel.js';
const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') node.className = value;
    else if (key in node && !key.startsWith('data-') && key !== 'aria-live') node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
};
const calls = [];
const frameLoads = [];
const fixture = {
  providers: () => ({ providers: [{
    id: 'offline.managed', name: '离线托管播放器',
    methods: ['home.getSections', 'home.listSection', 'catalog.getCategories',
      'catalog.list', 'search.search', 'media.getDetail', 'media.resolvePlayback']
  }] }),
  categories: () => ({ items: [] }),
  home: () => ({ items: [{ id: 'media_fixture_1234567', title: '托管播放器测试片' }] }),
  detail: () => ({ id: 'media_fixture_1234567', title: '托管播放器测试片', playlists: [{
    id: 'playlist_fixture_1234567', label: '本地线路', episodes: [
      { id: 'episode_fixture_000001', label: '第 1 集' },
      { id: 'episode_fixture_000002', label: '第 2 集' }
    ]
  }] }),
  resolve: body => ({
    mode: 'direct', format: 'progressive',
    url: 'https://upstream-fixture.example.com/media/' + body.episodeId + '.mp4',
    frameTicket: 'fixture_ticket_1234567'
  })
};
const apiRequest = async (path, options = {}) => {
  const op = path.split('/').pop();
  const body = options.body || {};
  calls.push({ op, body });
  if (!fixture[op]) throw new Error('unexpected fixture API operation: ' + op);
  return fixture[op](body);
};
window.__hghubFixture = {
  calls, frameLoads,
  dispose: mountHgHubPanel(document.querySelector('#root'), {
    h, apiRequest, stageRoot: document.querySelector('#stage'),
    registerBack(fn) { window.fixtureBack = fn; },
    onProviders(items, select) {
      const button = document.querySelector('#choose');
      button.disabled = false;
      button.onclick = () => select(items[0].id);
    }
  })
};
"""


def make_media(path: Path) -> None:
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10",
        "-t", "32", "-an", "-c:v", "libx264", "-preset", "ultrafast",
        "-g", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if not path.is_file() or path.stat().st_size < 1000:
        raise RuntimeError("ffmpeg did not produce the managed-player fixture")


def wait_until(page, expression: str, timeout_ms: int = 10000) -> None:
    deadline = monotonic() + timeout_ms / 1000
    while monotonic() < deadline:
        if page.evaluate(expression):
            return
        page.wait_for_timeout(50)
    raise AssertionError(f"timed out waiting for browser condition: {expression}")


class Handler(BaseHTTPRequestHandler):
    frame: dict
    harness: str
    frame_count = 0
    media_count = 0

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        if path == "/":
            body, content_type = HTML.encode(), "text/html; charset=utf-8"
            headers = {"content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self'; frame-src 'self'; child-src 'self'"}
        elif path == "/assets/hghub-panel.css":
            body, content_type = PANEL.with_suffix(".css").read_bytes(), "text/css"
            headers = {}
        elif path == "/assets/hls-policy.js":
            body, content_type = (PANEL.parent / "hls-policy.js").read_bytes(), "text/javascript; charset=utf-8"
            headers = {}
        elif path == "/assets/hghub-panel.js":
            body, content_type = PANEL.read_bytes(), "text/javascript; charset=utf-8"
            headers = {}
        elif path == "/assets/vendor/hls.min.js":
            body, content_type = (PANEL.parent / "vendor/hls.min.js").read_bytes(), "text/javascript"
            headers = {}
        elif path == "/test-harness.js":
            body, content_type = self.harness.encode(), "text/javascript; charset=utf-8"
            headers = {}
        elif path == "/api/hghub/frame":
            query = parse_qs(parsed.query)
            if query.get("ticket") != [TICKET]:
                self.send_error(400, "bad fixture ticket")
                return
            type(self).frame_count += 1
            body = self.frame["html"].encode()
            content_type = "text/html; charset=utf-8"
            headers = {"content-security-policy": self.frame["policy"]}
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def run_check(evidence_path: Path | None = None, hls=False) -> dict:
    assert PANEL.is_file(), f"missing actual panel module: {PANEL}"
    with TemporaryDirectory(prefix="mytv-hghub-managed-") as temp:
        media = Path(temp) / MEDIA_FILE
        make_media(media)
        # Use the actual Pages frame response, with only account storage and the bridge stubbed.
        Handler.frame = json.loads(subprocess.check_output(["node","--input-type=module","-e", """
import pages from './dist/pages/_worker.js';
const DB={prepare(){return {bind(){return this},async first(){
  return {user_id:'fixture',csrf_token:'fixture',disabled:0,expires_at:Date.now()+60000};
}}}};
const r=await pages.fetch(new Request('https://mytv.invalid/api/hghub/frame?ticket=fixture_ticket_1234567',
  {headers:{cookie:'mytv_session=fixture'}}),{DB,HGHUB_BRIDGE:{fetch:async()=>Response.json({hosts:['upstream-fixture.example.com','segments-fixture.example.com']})}});
if(!r.ok) throw Error(String(r.status));
console.log(JSON.stringify({html:await r.text(),policy:r.headers.get('content-security-policy')}));
"""],cwd=ROOT))
        Handler.harness = HARNESS
        if hls:
            Handler.harness = HARNESS.replace("format: 'progressive'", "format: 'hls'").replace(".mp4'", ".m3u8'")
            subprocess.run(["ffmpeg","-loglevel","error","-i",str(media),"-c","copy","-hls_list_size","0","-hls_time","2","-hls_base_url","https://segments-fixture.example.com/","-f","hls","clip.m3u8"],cwd=temp,check=True)
        Handler.frame_count = 0
        Handler.media_count = 0
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f"{ORIGIN}:{server.server_port}"
        page_errors = []
        external_attempts = []
        evidence = {
            "origin": origin,
            "media_seconds": 32, "format": "hls" if hls else "mp4",
            "ticket": TICKET,
            "parent_upstream_attempts": external_attempts,
            "frame_requests": 0,
            "media_requests": 0,
            "events": [],
        }
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome", headless=True)
                page = browser.new_page(service_workers="block")
                page.set_default_timeout(10000)
                page.on("pageerror", lambda error: page_errors.append(str(error)))

                def route_request(route):
                    request_url = route.request.url
                    if request_url.startswith(origin + "/"):
                        route.continue_()
                    elif request_url.startswith(UPSTREAM_ORIGIN + "/media/") and route.request.frame != page.main_frame:
                        Handler.media_count += 1
                        route.fulfill(content_type="application/vnd.apple.mpegurl" if hls else "video/mp4",
                                      body=(media.with_name("clip.m3u8") if hls else media).read_bytes(),
                                      headers={"cache-control":"no-store","access-control-allow-origin":"*"})
                    elif hls and request_url.startswith("https://segments-fixture.example.com/clip") and route.request.frame != page.main_frame:
                        name = Path(urlsplit(request_url).path).name
                        assert name.endswith(".ts")
                        Handler.media_count += 1
                        route.fulfill(content_type="video/mp2t",body=media.with_name(name).read_bytes(),headers={"access-control-allow-origin":"*"})
                    else:
                        external_attempts.append(request_url)
                        route.abort()

                page.route("**/*", route_request)
                page.goto(origin + "/")
                page.locator("#choose").click()
                assert page.locator("#root select:visible").count() == 0 or page.locator("#root select[aria-label='点播来源']:visible").count() == 0
                page.get_by_role("button", name="托管播放器测试片").wait_for()
                page.get_by_role("button", name="托管播放器测试片").click()
                page.get_by_role("heading", name="托管播放器测试片").wait_for()
                episodes = page.locator('[data-hghub-action="episode"]')
                assert episodes.count() == 2

                started = monotonic()
                episodes.first.click()
                iframe = page.locator(".hghub-player iframe")
                iframe.wait_for()
                frame = page.frame_locator(".hghub-player iframe")
                video = frame.locator("video")
                video.wait_for()
                wait_until(page, """() => {
                  const frame = document.querySelector('.hghub-player iframe');
                  const video = frame && frame.contentDocument && frame.contentDocument.querySelector('video');
                  return video && video.videoWidth === 320 && video.videoHeight === 180 && video.readyState >= 2 && video.currentTime > 0.2;
                }""", 15000)
                evidence["firstObservedFrameMs"] = round((monotonic()-started)*1000)
                first_start = video.evaluate("v => v.currentTime")
                wait_until(page, f"""() => {{
                  const frame = document.querySelector('.hghub-player iframe');
                  const video = frame && frame.contentDocument && frame.contentDocument.querySelector('video');
                  return video && video.currentTime >= {first_start + 30};
                }}""", 35000)
                first_time = video.evaluate("v => v.currentTime")
                evidence["events"].append({"event": "first_frame_and_30_seconds", "start": first_start, "end": first_time})

                assert page.locator("#stage iframe").count() == 1
                first_frame = iframe.element_handle()
                assert page.locator("#stage").evaluate("s => getComputedStyle(s).display === 'grid'")
                page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
                dock = page.locator('.hghub-player[data-docked="true"]')
                dock.wait_for(timeout=5000)
                assert dock.evaluate("p => getComputedStyle(p).position === 'fixed'")
                dock.locator('[data-hghub-action="restore-player"]').click()
                wait_until(page, "() => Math.abs(document.querySelector('.hghub-player-anchor').getBoundingClientRect().top) < 2")
                page.set_viewport_size({"width": 390, "height": 800})
                page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
                bar = page.locator('.hghub-player[data-docked="true"][data-compact="true"]')
                bar.wait_for(timeout=5000)
                assert bar.bounding_box()["height"] <= 64, bar.bounding_box()
                bar.locator('[data-hghub-action="expand-dock"]').click()
                page.locator('[data-hghub-action="restore-player"]').click(timeout=4000)
                assert first_frame.evaluate("frame => frame === document.querySelector('#stage iframe')")
                page.set_viewport_size({"width": 1280, "height": 800})
                evidence["events"].append({"event": "compact_restore_same_frame"})
                page.evaluate("window.previousVideo=document.querySelector('iframe').contentDocument.querySelector('video')")
                episodes.nth(1).click()
                wait_until(page, "() => document.querySelectorAll('.hghub-player iframe').length === 1", 10000)
                wait_until(page, "() => window.__hghubFixture.calls.filter(x => x.op === 'resolve').at(-1)?.body.episodeId === 'episode_fixture_000002'", 10000)
                second_video = page.frame_locator(".hghub-player iframe").locator("video")
                second_video.wait_for()
                wait_until(page, "() => { const f=document.querySelector('.hghub-player iframe'); const v=f&&f.contentDocument&&f.contentDocument.querySelector('video'); return v && v.readyState >= 2 && v.currentTime > 0.2; }", 15000)
                assert first_frame.evaluate("frame => !frame.isConnected")
                assert page.evaluate("previousVideo.paused && !previousVideo.hasAttribute('src')")
                evidence["events"].append({"event": "episode_switch", "second_episode": "episode_fixture_000002"})

                second_frame = page.locator(".hghub-player iframe").element_handle()
                page.evaluate("window.previousVideo=document.querySelector('iframe').contentDocument.querySelector('video')")
                assert page.evaluate("window.fixtureBack()")
                assert page.locator("#stage iframe").count() == 0
                assert page.evaluate("window.fixtureBack()")
                assert not page.evaluate("window.fixtureBack()")
                page.evaluate("window.__hghubFixture.dispose()")
                wait_until(page, "() => document.querySelector('#root').children.length === 0")
                assert second_frame.evaluate("frame => !frame.isConnected")
                assert page.evaluate("previousVideo.paused && !previousVideo.hasAttribute('src')")
                evidence["events"].append({"event": "cleanup", "root_children": 0})
                assert not external_attempts, external_attempts
                assert not page_errors, page_errors
                evidence["frame_requests"] = Handler.frame_count
                evidence["media_requests"] = Handler.media_count
                assert Handler.frame_count == 2, Handler.frame_count
                assert Handler.media_count >= 2, Handler.media_count
                browser.close()
        finally:
            server.shutdown()
            server.server_close()
        if evidence_path:
            evidence_path.parent.mkdir(parents=True, exist_ok=True)
            evidence_path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", type=Path, help="write JSON evidence to this path")
    parser.add_argument("--hls",action="store_true")
    args = parser.parse_args()
    evidence = run_check(args.evidence, args.hls)
    print("PASS managed iframe playback: first frame, continuous 30 seconds, episode switch and cleanup")
    print("EVIDENCE " + json.dumps(evidence, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
