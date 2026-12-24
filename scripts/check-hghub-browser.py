"""Playwright integration check for the lazy-loaded HGhub panel and CSP."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PANEL = ROOT / "public/assets/hghub-panel.js"
HEADERS = ROOT / "public/_headers"
ALLOWED_MEDIA_ORIGIN = "https://media.example.com"
BLOCKED_MEDIA_ORIGIN = "https://blocked.example.net"
POLICY_RULE = "media-src 'self' blob:; connect-src 'self';"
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
const root = document.querySelector('#root');
const calls = [];
const violations = [];
document.addEventListener('securitypolicyviolation', event => violations.push({
  directive: event.effectiveDirective, blockedURI: event.blockedURI
}));
let hasProvider = new URLSearchParams(location.search).has('providers');
let blockedMedia = false;
const fixture = {
  providers: () => ({ providers: hasProvider ? [{ id: 'demo.provider', name: '本地模拟来源', version: '1.0' }] : [] }),
  categories: () => ({ items: [{ id: 'cat_000000000000001', title: '电影' }] }),
  home: () => ({ items: [{ id: 'home_00000000000001', title: '首页影片' }] }),
  search: body => ({ items: [{ id: 'search_0000000000001', title: '搜索命中：' + body.query }] }),
  detail: () => ({ id: 'media_00000000000001', title: '本地直连测试片', description: '浏览器解码验证', playlists: [
    { id: 'list_000000000000001', label: '正片', episodes: [
      { id: 'episode_000000000001', label: '第 1 集' },
      { id: 'episode_000000000002', label: '第 2 集' }
    ] }
  ] }),
  resolve: () => ({ mode: 'direct', url: (blockedMedia ? 'https://blocked.example.net' : 'https://media.example.com') + '/sample.mp4?fixture=local', format: 'progressive' })
};
const apiRequest = async (path, options = {}) => {
  const op = path.split('/').pop();
  const body = options.body || {};
  calls.push({ op, body });
  if (!fixture[op]) throw new Error('unexpected API operation: ' + op);
  return fixture[op](body);
};
window.hghub = {
  calls, violations,
  setBlockedMedia: value => { blockedMedia = value; },
  dispose: mountHgHubPanel(root, { h, apiRequest })
};
"""
HTML = """<!doctype html>
<meta charset="utf-8">
<title>HGhub local integration</title>
<main id="root"></main>
<script type="module" src="/test-harness.js"></script>
"""


def make_clip(path: Path):
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
        "-t", "3", "-an", "-c:v", "libx264", "-preset", "ultrafast",
        "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if not path.is_file() or path.stat().st_size < 1000:
        raise RuntimeError("ffmpeg did not produce the local MP4 fixture")


def test_csp():
    lines = HEADERS.read_text(encoding="utf-8").splitlines()
    policy = next(line.strip().split(":", 1)[1].strip() for line in lines
                  if line.strip().startswith("Content-Security-Policy:"))
    if policy.count(POLICY_RULE) != 1:
        raise AssertionError("public/_headers no longer has the expected HGhub CSP insertion point")
    return policy.replace(
        POLICY_RULE,
        f"media-src 'self' blob: {ALLOWED_MEDIA_ORIGIN}; connect-src 'self' {ALLOWED_MEDIA_ORIGIN};",
    )


def wait_until(page, expression, timeout_ms=8000):
    deadline = monotonic() + timeout_ms / 1000
    while monotonic() < deadline:
        if page.evaluate(expression):
            return
        page.wait_for_timeout(50)
    raise AssertionError(f"timed out waiting for browser condition: {expression}")


class Handler(BaseHTTPRequestHandler):
    csp = ""

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/":
            body, content_type = HTML.encode(), "text/html; charset=utf-8"
        elif path == "/assets/hls-policy.js":
            body, content_type = (PANEL.parent / "hls-policy.js").read_bytes(), "text/javascript; charset=utf-8"
            headers = {}
        elif path == "/assets/hghub-panel.js":
            body, content_type = PANEL.read_bytes(), "text/javascript; charset=utf-8"
        elif path == "/test-harness.js":
            body, content_type = HARNESS.encode(), "text/javascript; charset=utf-8"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Security-Policy", self.csp)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def main():
    assert PANEL.is_file(), f"missing actual panel module: {PANEL}"
    policy = test_csp()
    with TemporaryDirectory(prefix="mytv-hghub-") as temp:
        clip = Path(temp) / "sample.mp4"
        make_clip(clip)
        Handler.csp = policy
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        errors = []
        served_media = []
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                page = browser.new_page(service_workers="block")
                page.set_default_timeout(8000)
                page.on("pageerror", lambda error: errors.append(error.stack))

                def local_only(route):
                    request_url = route.request.url
                    if request_url.startswith(ALLOWED_MEDIA_ORIGIN + "/"):
                        served_media.append(urlsplit(request_url).netloc)
                        route.fulfill(path=clip, content_type="video/mp4", headers={
                            "Access-Control-Allow-Origin": "*",
                            "Cache-Control": "no-store",
                        })
                    elif request_url.startswith(BLOCKED_MEDIA_ORIGIN + "/"):
                        served_media.append(urlsplit(request_url).netloc)
                        route.fulfill(path=clip, content_type="video/mp4", headers={
                            "Access-Control-Allow-Origin": "*",
                            "Cache-Control": "no-store",
                        })
                    elif request_url.startswith(origin + "/"):
                        route.continue_()
                    else:
                        route.abort()

                page.route("**/*", local_only)
                page.goto(origin + "/")
                wait_until(page, "() => window.hghub && document.querySelector('#root').children.length === 0")
                assert page.evaluate("window.hghub.calls.map(x => x.op)") == ["providers"]
                print("PASS no-provider response keeps the independent panel hidden")

                response = page.goto(origin + "/?providers=1")
                assert response.headers.get("content-security-policy") == policy
                wait_until(page, "() => document.querySelector('.hghub-panel') && !document.querySelector('.hghub-panel').hidden")
                assert page.evaluate("window.hghub.calls.map(x => x.op)") == ["providers"], "closed panel must not load category or home data"
                page.locator(".hghub-summary").click()
                wait_until(page, "() => window.hghub.calls.some(x => x.op === 'home') && window.hghub.calls.some(x => x.op === 'categories')")
                page.get_by_role("button", name="首页影片", exact=True).wait_for()
                print("PASS lazy panel requests categories and home only after opening")

                page.get_by_label("搜索点播内容").fill("本地回归")
                page.get_by_role("button", name="搜索", exact=True).click()
                page.get_by_role("button", name="搜索命中：本地回归", exact=True).wait_for()
                assert page.evaluate("window.hghub.calls.some(x => x.op === 'search' && x.body.query === '本地回归')")
                page.get_by_role("button", name="搜索命中：本地回归", exact=True).click()
                page.get_by_role("heading", name="本地直连测试片").wait_for()
                episodes = page.locator('[data-hghub-action="episode"]')
                assert episodes.count() == 2
                assert page.get_by_role("heading", name="正片").is_visible()
                print("PASS simulated search → detail → playlist and episode selection")

                episodes.first.click()
                video = page.locator(".hghub-player video")
                try:
                    wait_until(page, """() => {
                      const v = document.querySelector('.hghub-player video');
                      return v && v.videoWidth > 0 && v.videoHeight > 0 && v.readyState >= 2 && v.currentTime > 0;
                    }""", timeout_ms=15000)
                except Exception:
                    print("Media diagnostics:", page.evaluate("""() => {
                      const v = document.querySelector('.hghub-player video');
                      return {video: v && {readyState:v.readyState, networkState:v.networkState,
                        error:v.error && {code:v.error.code,message:v.error.message},src:v.currentSrc},
                        violations:window.hghub.violations, calls:window.hghub.calls};
                    }"""), "served:", served_media)
                    raise
                dims = video.evaluate("v => [v.videoWidth, v.videoHeight, v.currentTime]")
                assert dims[0] == 320 and dims[1] == 180, dims
                assert served_media == ["media.example.com"], served_media
                resolve = next(c for c in page.evaluate("window.hghub.calls") if c["op"] == "resolve")
                assert resolve["body"]["mediaId"] == "media_00000000000001"
                assert resolve["body"]["playlistId"] == "list_000000000000001"
                assert resolve["body"]["episodeId"] == "episode_000000000001"
                print(f"PASS generated MP4 decoded through the CSP-allowed cross-origin at {dims[2]:.2f}s")

                page.evaluate("window.hghub.setBlockedMedia(true)")
                page.locator('[data-hghub-action="refresh-play"]').click()
                wait_until(page, "() => window.hghub.violations.some(v => v.directive === 'media-src' && v.blockedURI.includes('blocked.example.net'))")
                assert served_media == ["media.example.com"], f"CSP should block unlisted media before request: {served_media}"
                print("PASS CSP blocks an unlisted media origin before the request reaches the route")

                video_handle = video.element_handle()
                page.evaluate("window.hghub.dispose()")
                wait_until(page, "() => document.querySelector('#root').children.length === 0")
                assert video_handle.evaluate("v => !v.isConnected && v.paused && !v.getAttribute('src')")
                assert not errors, errors
                print("PASS destroy removes panel and stops/clears the media element")
                browser.close()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
