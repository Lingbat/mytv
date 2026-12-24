"""Offline browser regression for HGhub HLS manifest and segment CSP."""
import json
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
MANIFEST_HOST = "manifest-fixture.example.com"
SEGMENT_HOST = "segments-fixture.example.net"
ORIGIN = "https://mytv.invalid"

PAGE = """<!doctype html><meta charset=utf-8><main></main>
<script src="/assets/vendor/hls.min.js"></script>
<script type="module" src="/test.js"></script>"""

APP_MODULE = r"""import { mountHgHubPanel } from '/assets/hghub-panel.js';
const h=(tag,attrs={},...children)=>{
  const el=document.createElement(tag);
  for(const [key,value] of Object.entries(attrs||{})){
    if(key==='class')el.className=value;
    else if(key in el && !key.startsWith('data-') && key!=='aria-live')el[key]=value;
    else el.setAttribute(key,value);
  }
  for(const child of children.flat(Infinity)){
    if(child==null||child===false)continue;
    el.append(child instanceof Node?child:document.createTextNode(String(child)));
  }
  return el;
};
window.__fixtureCalls=[];
window.__csp={connectSegment:0,other:0};
document.addEventListener('securitypolicyviolation',event=>{
  if(event.effectiveDirective==='connect-src' && event.blockedURI.includes('segments-fixture.example.net'))window.__csp.connectSegment++;
  else window.__csp.other++;
});
const apiRequest=async(path,{body={}}={})=>{
  const op=path.split('/').pop();window.__fixtureCalls.push({op,body});
  if(op==='providers')return {providers:[{id:'offline.provider',name:'离线 HLS 测试',version:'1'}]};
  if(op==='categories')return {items:[]};
  if(op==='home')return {items:[{id:'media_handle_00000001',title:'离线测试片'}]};
  if(op==='detail')return {id:'media_handle_00000001',title:'离线测试片',playlists:[{id:'list_handle_00000001',label:'正片',episodes:[{id:'episode_handle_0000001',label:'第 1 集'},{id:'episode_handle_0000002',label:'第 2 集'}]}]};
  if(op==='resolve')return {mode:'direct',format:'hls',url:window.__fixturePlaylists[body.episodeId]};
  throw new Error('unexpected fixture operation');
};
window.__dispose=mountHgHubPanel(document.querySelector('main'),{h,apiRequest});
"""


def csp_with_hosts(hosts):
    headers = (ROOT / "public/_headers").read_text(encoding="utf-8")
    helper = """import { withHghubMediaHosts } from './scripts/hghub-csp.mjs';
let input=''; for await (const chunk of process.stdin) input+=chunk;
const data=JSON.parse(input);
process.stdout.write(withHghubMediaHosts(data.headers,data.hosts));
"""
    result = subprocess.run(
        ["node", "--input-type=module", "-e", helper],
        input=json.dumps({"headers": headers, "hosts": hosts}),
        text=True,
        capture_output=True,
        check=True,
        cwd=ROOT,
    )
    return next(
        line.strip().split(":", 1)[1].strip()
        for line in result.stdout.splitlines()
        if "Content-Security-Policy:" in line
    )


def make_hls(directory, prefix, source):
    playlist = directory / f"{prefix}.m3u8"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", source,
            "-t", "60", "-an", "-c:v", "libx264", "-preset", "ultrafast",
            "-pix_fmt", "yuv420p", "-g", "40", "-sc_threshold", "0",
            "-f", "hls", "-hls_time", "4", "-hls_list_size", "0",
            "-hls_playlist_type", "vod", "-hls_segment_filename",
            str(directory / f"{prefix}-segment%02d.ts"), str(playlist),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    lines = playlist.read_text(encoding="utf-8").splitlines()
    segment_files = []
    rewritten = []
    for line in lines:
        if line and not line.startswith("#"):
            segment = Path(line).name
            if not segment.startswith(f"{prefix}-segment") or not segment.endswith(".ts"):
                raise AssertionError("ffmpeg emitted an unexpected segment reference")
            segment_files.append(segment)
            rewritten.append(f"https://{SEGMENT_HOST}/{segment}")
        else:
            rewritten.append(line)
    if not segment_files or not all((directory / name).is_file() for name in segment_files):
        raise AssertionError("ffmpeg did not produce HLS transport stream segments")
    return ("\n".join(rewritten) + "\n").encode(), {
        name: (directory / name).read_bytes() for name in segment_files
    }


def wait_until(page, predicate, timeout_ms=10000):
    deadline = time.monotonic() + timeout_ms / 1000
    while time.monotonic() < deadline:
        if page.evaluate(predicate):
            return
        page.wait_for_timeout(50)
    raise AssertionError("timed out waiting for offline browser condition")


def run_case(browser, playlists, segments, policy, allow_segment):
    page = browser.new_page(service_workers="block")
    page.set_default_timeout(10000)
    page_errors = []
    counts = {"manifest": {}, "segment": 0}
    page.on("pageerror", lambda error: page_errors.append(type(error).__name__))

    def route_request(route):
        request_url = route.request.url
        parsed = urlsplit(request_url)
        if parsed.netloc == MANIFEST_HOST and parsed.path.lstrip("/") in playlists:
            name = parsed.path.lstrip("/")
            counts["manifest"][name] = counts["manifest"].get(name, 0) + 1
            route.fulfill(status=200, content_type="application/vnd.apple.mpegurl",
                          headers={"Access-Control-Allow-Origin": "*"}, body=playlists[name])
            return
        if parsed.netloc == SEGMENT_HOST and parsed.path.lstrip("/") in segments:
            counts["segment"] += 1
            route.fulfill(status=200, content_type="video/mp2t",
                          headers={"Access-Control-Allow-Origin": "*"},
                          body=segments[parsed.path.lstrip("/")])
            return
        if parsed.netloc == urlsplit(ORIGIN).netloc:
            if parsed.path == "/":
                route.fulfill(status=200, content_type="text/html",
                              headers={"Content-Security-Policy": policy}, body=PAGE)
            elif parsed.path == "/test.js":
                route.fulfill(status=200, content_type="application/javascript", body=APP_MODULE)
            elif parsed.path in ("/assets/hls-policy.js", "/assets/hghub-panel.js", "/assets/vendor/hls.min.js"):
                local = ROOT / "public" / parsed.path.lstrip("/")
                route.fulfill(status=200, content_type="application/javascript", path=local)
            else:
                route.abort()
            return
        route.abort()

    page.route("**/*", route_request)
    page.goto(ORIGIN + "/")
    playlist_urls = {
        "episode_handle_0000001": f"https://{MANIFEST_HOST}/episode1.m3u8",
        "episode_handle_0000002": f"https://{MANIFEST_HOST}/episode2.m3u8",
    }
    page.evaluate("urls => { window.__fixturePlaylists=urls }", playlist_urls)
    page.locator(".hghub-summary").click()
    page.locator(".hghub-item").first.wait_for()
    page.locator(".hghub-item").first.click()
    page.locator('[data-hghub-action="episode"]').first.click()

    if allow_segment:
        wait_until(page, "() => { const v=document.querySelector('video'); return v && v.videoWidth===320 && v.videoHeight===180 && v.currentTime>0.2; }", 15000)
        assert counts["manifest"].get("episode1.m3u8", 0) >= 1, counts
        assert counts["segment"] >= 1, counts
        assert page_errors == [], page_errors
        video1 = page.locator("video")
        wait_until(page, "() => { const v=document.querySelector('video'); return v && v.duration>=59 && v.videoWidth===320; }", 15000)
        duration = video1.evaluate("v => v.duration")
        assert duration >= 59, duration
        video1.evaluate("v => { v.pause(); v.currentTime=41; }")
        wait_until(page, "() => { const v=document.querySelector('video'); return v && v.currentTime>=40.5 && v.currentTime<=42.5; }", 15000)
        seek_time = video1.evaluate("v => v.currentTime")
        assert 40.5 <= seek_time <= 42.5, seek_time
        print(f"PASS 60-second offline HLS seek reached {seek_time:.1f}s")

        old_video = video1.element_handle()
        page.locator('[data-hghub-action="episode"]').nth(1).click()
        wait_until(page, "() => { const v=document.querySelector('video'); return v && v.videoWidth===320 && v.duration>=59 && v.currentTime>0.2; }", 15000)
        latest_resolve = page.evaluate("window.__fixtureCalls.filter(x => x.op==='resolve').at(-1)")
        assert latest_resolve["body"]["episodeId"] == "episode_handle_0000002", latest_resolve
        assert counts["manifest"].get("episode2.m3u8", 0) >= 1, counts
        assert old_video.evaluate("v => !v.isConnected && v.paused && !v.getAttribute('src')")
        print("PASS episode switch loads the second direct HLS playlist and clears the first video")

        new_video = page.locator("video").element_handle()
        page.evaluate("window.__dispose()")
        assert new_video.evaluate("v => !v.isConnected && v.paused && !v.getAttribute('src')")
        assert page.locator("main").evaluate("el => el.children.length") == 0
        print("PASS panel destroy detaches and clears the active HLS video")
        page.close()
    else:
        wait_until(page, "() => window.__csp.connectSegment>0", 10000)
        assert counts["manifest"].get("episode1.m3u8", 0) >= 1, counts
        assert counts["segment"] == 0, counts
        assert page.evaluate("window.__csp.connectSegment") >= 1
        page.locator(".hghub-player-status").filter(has_text="安全策略").wait_for(timeout=5000)
        print("PASS manifest-only CSP: manifest loaded and connect-src rejected TS requests")
        page.evaluate("window.__dispose()")
        page.close()


def main():
    assert (ROOT / "public/assets/vendor/hls.min.js").is_file()
    with tempfile.TemporaryDirectory(prefix="mytv-hghub-hls-") as temp:
        directory = Path(temp)
        playlist1, segments1 = make_hls(directory, "episode1", "testsrc=size=320x180:rate=10")
        playlist2, segments2 = make_hls(directory, "episode2", "color=c=blue:s=320x180:r=10")
        playlists = {"episode1.m3u8": playlist1, "episode2.m3u8": playlist2}
        segments = {**segments1, **segments2}
        manifest_only_policy = csp_with_hosts(MANIFEST_HOST)
        both_policy = csp_with_hosts(f"{MANIFEST_HOST},{SEGMENT_HOST}")
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            try:
                run_case(browser, playlists, segments, manifest_only_policy, False)
                run_case(browser, playlists, segments, both_policy, True)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
