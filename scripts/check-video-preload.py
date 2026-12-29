"""Measure local HLS VOD first frame and body bytes for cold and warm starts.

Requires ffmpeg, Python Playwright and Chromium (or CHROMIUM_PATH).
All media is synthesized locally. No application API or upstream is contacted.
"""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
ASSETS = {"/assets/" + name: ROOT / "public" / "assets" / name for name in (
    "hls-policy.js", "prefetch.js", "vendor/hls.min.js",
)}
HTML = """<!doctype html><meta charset="utf-8"><video muted playsinline></video>
<script src="/assets/vendor/hls.min.js"></script>
<script type="module">
import {canSchedulePrefetch, createPrefetchLoaders, findLevelIndex,
        nextEpisodePrefetchPolicy, prefetchNextEpisode} from '/assets/prefetch.js';
import {hlsPolicy, VIDEO_PRELOAD_MODE_KEY} from '/assets/hls-policy.js';

window.measure = async ({preloadMode, connection, skip, cold}) => {
    const video = document.querySelector('video');
    const url = '/p/master.m3u8';
    if (preloadMode) localStorage.setItem(VIDEO_PRELOAD_MODE_KEY, preloadMode);
    const options = {connection};
    const allowed = canSchedulePrefetch({
        ...options, bufferAheadSeconds: 12, stableForMs: 8000, visible: true,
    });
    const mediaEntries = () => performance.getEntriesByType('resource')
        .filter(entry => new URL(entry.name).pathname.startsWith('/p/'));
    const byteCount = entries => entries.reduce((sum, entry) => sum + entry.encodedBodySize, 0);
    const beforePrefetch = performance.now();
    const warm = allowed && !cold ? await prefetchNextEpisode({
        ...options, baseUrl: location.href, leaseId: 'local-fixture',
        requestGrant: async () => ({url, leaseId: 'local-fixture'}),
    }) : null;
    if (allowed && !cold && !warm?.ok) throw new Error('Fixture prefetch failed: ' + warm?.reason);
    const preloadMs = performance.now() - beforePrefetch;
    // Resource Timing entries for fetch streams are published asynchronously.
    if (warm) {
        for (let attempt = 0; byteCount(mediaEntries()) < warm.bytes && attempt < 30; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }
    const preloadEntries = mediaEntries();
    const preloadBytes = byteCount(preloadEntries);
    if (warm && warm.bytes !== preloadBytes) {
        throw new Error(`Transfer and cache byte counts disagree: ${preloadBytes} vs ${warm.bytes}`);
    }
    const metadata = {
        preloadMs: Math.round(preloadMs), preloadBytes, preloadRequests: preloadEntries.length,
        preloadSegments: warm?.segments.length ?? 0,
    };
    if (skip) {
        warm?.cache.clear();
        return metadata;
    }

    const hls = new Hls({
        ...hlsPolicy({warm: Boolean(warm)}, options), enableWorker: false,
        ...(warm ? {...createPrefetchLoaders(Hls, warm.cache, {baseUrl: location.href}), autoStartLoad: false} : {}),
    });
    const firstFrame = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('First frame timeout')), 10000);
        video.requestVideoFrameCallback(now => {
            clearTimeout(timeout);
            resolve(now - click);
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
            if (data.fatal) {
                clearTimeout(timeout);
                reject(new Error(data.details));
            }
        });
    });
    hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
    if (warm) hls.on(Hls.Events.MANIFEST_PARSED, () => {
        hls.startLevel = findLevelIndex(hls.levels, warm.variantUrl, location.href);
        hls.startLoad(0);
    });
    const click = performance.now();
    try {
        hls.attachMedia(video);
        const [, firstFrameMs] = await Promise.all([video.play(), firstFrame]);
        await new Promise(resolve => setTimeout(resolve, 2000));
        const playbackEntries = mediaEntries().slice(preloadEntries.length);
        return {
            ...metadata, firstFrameMs: Math.round(firstFrameMs),
            playbackBytes: byteCount(playbackEntries), playbackRequests: playbackEntries.length,
        };
    } finally {
        hls.destroy();
        warm?.cache.clear();
    }
};

window.checkCancellation = async () => {
    const controller = new AbortController();
    const pending = prefetchNextEpisode({
        baseUrl: location.href, leaseId: 'local-fixture', preloadMode: 'smooth',
        signal: controller.signal, connection: {effectiveType: '4g'},
        requestGrant: async () => ({url: '/p/master.m3u8', leaseId: 'local-fixture'}),
        fetchImpl: (url, init) => {
            const request = fetch(url, init);
            if (url.endsWith('.ts')) setTimeout(() => controller.abort(), 30);
            return request;
        },
    });
    const result = await pending;
    return {reason: result.reason, retainedCache: Boolean(result.cache)};
};
window.budget = nextEpisodePrefetchPolicy;
</script>"""


class FixtureHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "application/javascript",
        ".m3u8": "application/vnd.apple.mpegurl",
        ".ts": "video/mp2t",
    }

    def translate_path(self, path):
        if path in ASSETS:
            return str(ASSETS[path])
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if self.path.startswith("/p/"):
            sleep(0.12)
        try:
            super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_args):
        pass


def create_fixture(directory):
    media = directory / "p"
    media.mkdir()
    (directory / "index.html").write_text(HTML)
    (media / "master.m3u8").write_text(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=420000,RESOLUTION=320x180,'
        'CODECS="avc1.42c00d"\nvod.m3u8\n'
    )
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
        "-t", "24", "-an", "-c:v", "libx264", "-preset", "ultrafast",
        "-profile:v", "baseline", "-level", "1.3", "-g", "125",
        "-sc_threshold", "0", "-threads", "1", "-f", "hls",
        "-hls_time", "5", "-hls_playlist_type", "vod",
        "-hls_segment_filename", str(media / "vod-%d.ts"), str(media / "vod.m3u8"),
    ], check=True)


def run_case(browser, origin, **options):
    page = browser.new_page(service_workers="block")
    try:
        page.route("**/*", lambda route: route.continue_()
                   if route.request.url.startswith(origin + "/") else route.abort())
        if options.get("connection", {}).get("effectiveType") == "3g":
            devtools = page.context.new_cdp_session(page)
            devtools.send("Network.emulateNetworkConditions", {
                "offline": False, "latency": 150, "downloadThroughput": 250 * 1024,
                "uploadThroughput": 125 * 1024, "connectionType": "cellular3g",
            })
        page.goto(origin, wait_until="load")
        page.wait_for_function("typeof window.measure === 'function'")
        return page.evaluate("window.measure", options)
    finally:
        page.context.close()


def measure(browser, origin, trials):
    results = {}
    for pair in range(trials):
        scenarios = {
            "cold": {"cold": True, "preloadMode": "balanced", "connection": {"effectiveType": "4g"}},
            "warm": {"preloadMode": "balanced", "connection": {"effectiveType": "4g"}},
            "weak-cold": {"cold": True, "preloadMode": "smooth", "connection": {"effectiveType": "3g"}},
            "weak-warm": {"preloadMode": "smooth", "connection": {"effectiveType": "3g"}},
        }
        for name in scenarios if pair % 2 == 0 else reversed(scenarios):
            run = run_case(browser, origin, **scenarios[name])
            assert run["preloadSegments"] == {"cold": 0, "warm": 2, "weak-cold": 0, "weak-warm": 1}[name], run
            results.setdefault(name, []).append(run)

    summary = {
        name: {key: median(run[key] for run in runs) for key in runs[0]}
        for name, runs in results.items()
    }
    skipped = run_case(browser, origin, preloadMode="smooth", connection={"effectiveType": "4g"}, skip=True)
    assert skipped["preloadBytes"] > 0 and skipped["preloadSegments"] == 2, skipped
    page = browser.new_page(service_workers="block")
    try:
        page.goto(origin, wait_until="load")
        cancellation = page.evaluate("window.checkCancellation()")
    finally:
        page.context.close()
    assert cancellation == {"reason": "aborted", "retainedCache": False}, cancellation
    savings = {}
    for cold, warm in [("cold", "warm"), ("weak-cold", "weak-warm")]:
        savings[warm] = {
            "firstFrameSavedMs": summary[cold]["firstFrameMs"] - summary[warm]["firstFrameMs"],
            "extraBytesThrough2sAfterFrame": (
                summary[warm]["preloadBytes"] + summary[warm]["playbackBytes"] - summary[cold]["playbackBytes"]
            ),
        }
    print(json.dumps({
        "trialsPerCase": trials, "median": summary, "differences": savings,
        "unusedPreloadBytesWhenSkipped": skipped["preloadBytes"], "cancellation": cancellation,
        "samples": results,
    }, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trials", type=int, default=3)
    args = parser.parse_args()
    if args.trials < 1:
        parser.error("--trials must be positive")
    with TemporaryDirectory(prefix="mytv-preload-") as temp, sync_playwright() as engine:
        create_fixture(Path(temp))
        handler = partial(FixtureHandler, directory=temp)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            launch_options = {"args": ["--autoplay-policy=no-user-gesture-required"]}
            if os.environ.get("CHROMIUM_PATH"):
                launch_options["executable_path"] = os.environ["CHROMIUM_PATH"]
            try:
                browser = engine.chromium.launch(**launch_options)
                try:
                    measure(browser, f"http://127.0.0.1:{server.server_port}", args.trials)
                finally:
                    browser.close()
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    main()
