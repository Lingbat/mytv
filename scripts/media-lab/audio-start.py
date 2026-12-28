"""Measure first decoded PCM from a local diagnostic tone, with and without preloading."""
import argparse
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep

from playwright.sync_api import sync_playwright

PRELOADER = Path(__file__).with_name("audio-preload.js").read_bytes()
PAGE = b"""<!doctype html><meta charset="utf-8"><audio></audio>
<script type="module">
import {createAudioPreloader} from '/audio-preload.js';
window.measure = async ({kind, warm, long}) => {
  const audio = document.querySelector('audio');
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  const silence = context.createGain();
  silence.gain.value = 0;
  context.createMediaElementSource(audio).connect(analyser).connect(silence).connect(context.destination);
  await context.resume();
  const url = '/p/' + kind + (long ? '-long' : '');
  const cache = createAudioPreloader({maxBytes: 32768, connection: {effectiveType: '4g'}});
  const warmStarted = performance.now();
  const result = warm ? await cache.preload({kind, id:'selected', currentStationId:'selected', url}) : null;
  const preparationMs = warm ? performance.now() - warmStarted : 0;
  const warmed = result ? cache.take(kind, 'selected') : null;
  const objectUrl = warmed?.complete
    ? URL.createObjectURL(new Blob([warmed.bytes], {type: warmed.contentType}))
    : null;
  const clicked = performance.now();
  const samples = new Float32Array(analyser.fftSize);
  let firstPcmMs;
  try {
    audio.src = objectUrl || url;
    await audio.play();
    while (performance.now() - clicked < 3000) {
      analyser.getFloatTimeDomainData(samples);
      if (samples.some(sample => Math.abs(sample) > .005)) {
        firstPcmMs = performance.now() - clicked;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    if (!Number.isFinite(firstPcmMs)) throw new Error('No nonzero decoded PCM');
    return {
      firstPcmMs: Math.round(firstPcmMs),
      preparationMs: Math.round(preparationMs),
      cachedBytes: warmed?.bytes.length || 0,
      usedCache: Boolean(objectUrl),
    };
  } finally {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    cache.clear();
    await context.close();
  }
};
</script>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def respond(self, data, content_type, status=200, content_range=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        if content_range:
            self.send_header("Content-Range", content_range)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            return
        if self.path.startswith("/p/"):
            self.server.transfers.append(len(data))

    def do_GET(self):
        if self.path == "/":
            return self.respond(PAGE, "text/html")
        if self.path == "/audio-preload.js":
            return self.respond(PRELOADER, "text/javascript")
        if self.path not in self.server.media:
            return self.send_error(404)
        sleep(.15)
        data = self.server.media[self.path]
        if self.path.startswith("/p/music"):
            # Model a seekable file. The station stays a range-ignoring 200 stream.
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
            if match:
                start = int(match[1])
                end = min(int(match[2]) if match[2] else len(data) - 1, len(data) - 1)
                if start > end:
                    return self.send_error(416)
                return self.respond(data[start:end + 1], "audio/wav", 206,
                                    f"bytes {start}-{end}/{len(data)}")
        return self.respond(data, "audio/wav")


def tone(directory, name, duration):
    path = directory / (name + ".wav")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                    "sine=frequency=440:sample_rate=16000", "-t", duration, str(path)], check=True)
    return path.read_bytes()


def measure(browser, server, options):
    origin = f"http://127.0.0.1:{server.server_port}"
    server.transfers.clear()
    page = browser.new_page(service_workers="block")
    try:
        page.route("**/*", lambda route: route.continue_()
                   if route.request.url.startswith(origin + "/") else route.abort())
        page.goto(origin)
        page.wait_for_function("typeof window.measure === 'function'")
        row = page.evaluate("window.measure", options)
        row["responseBytesWritten"] = sum(server.transfers)
        row["mediaResponses"] = len(server.transfers)
        return row
    finally:
        page.context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    with TemporaryDirectory() as temp, sync_playwright() as pw, ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        short = tone(Path(temp), "short", "0.6")
        long = tone(Path(temp), "long", "3")
        server.media = {"/p/music": short, "/p/music-long": long, "/p/radio": long}
        server.transfers = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"),
                                     args=["--autoplay-policy=no-user-gesture-required"])
        cases = [(kind, long, warm) for kind, long in (("music", False), ("music", True), ("radio", False))
                 for warm in (False, True)]
        samples = {}
        try:
            for trial in range(args.runs):
                for kind, long, warm in cases if trial % 2 == 0 else reversed(cases):
                    name = kind + ("-long" if long else "") + ("-warm" if warm else "-cold")
                    row = measure(browser, server, dict(kind=kind, long=long, warm=warm))
                    assert row["usedCache"] == (kind == "music" and warm and not long), row
                    samples.setdefault(name, []).append(row)
        finally:
            browser.close()
            server.shutdown()
            thread.join()
        summary = {name: {key: median(row[key] for row in rows) for key in rows[0] if key != "usedCache"}
                   for name, rows in samples.items()}
        print(json.dumps(dict(runs=args.runs, median=summary, samples=samples), indent=2))


if __name__ == "__main__":
    main()
