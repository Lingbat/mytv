#!/usr/bin/env python3
"""Local synthetic WAV experiment; reports preparation latency and server bytes."""
import io
import json
import math
import os
import struct
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
buf = io.BytesIO()
with wave.open(buf, 'wb') as wav:
    wav.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
    wav.writeframes(b''.join(struct.pack('<h', int(3000 * math.sin(2 * math.pi * 440 * i / 8000))) for i in range(8000)))
MEDIA = buf.getvalue()
counts = {'bytes': 0, 'requests': 0, 'radio_200_bytes': 0, 'radio_200_cancelled': False}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == '/audio-preload.js':
            data = (ROOT / 'scripts/media-lab/audio-preload.js').read_bytes()
            self.send_response(200); self.send_header('Content-Type', 'text/javascript'); self.end_headers(); self.wfile.write(data); return
        if self.path == '/p/radio-no-range':
            self.send_response(200)
            self.send_header('Content-Type', 'audio/wav')
            self.send_header('Content-Length', str(256 * 1024))
            self.end_headers()
            try:
                for _ in range(64):
                    self.wfile.write(b'\0' * 4096); self.wfile.flush()
                    counts['radio_200_bytes'] += 4096
                    time.sleep(.02)
            except (BrokenPipeError, ConnectionResetError):
                counts['radio_200_cancelled'] = True
            return
        if self.path != '/p/media':
            self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(b'<!doctype html>'); return
        time.sleep(.12)  # fixed artificial request latency, not an internet model
        spec = self.headers.get('Range', '')
        ranged = spec.startswith('bytes=')
        start, end = 0, len(MEDIA) - 1
        if ranged:
            first, last = spec[6:].split('-')
            start = int(first or 0)
            end = min(end, int(last) if last else end)
        data = MEDIA[start:end + 1]
        self.send_response(206 if ranged else 200)
        self.send_header('Content-Type', 'audio/wav'); self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        if ranged: self.send_header('Content-Range', f'bytes {start}-{end}/{len(MEDIA)}')
        self.end_headers(); self.wfile.write(data)
        counts['bytes'] += len(data); counts['requests'] += 1

server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH'), args=['--autoplay-policy=no-user-gesture-required'])
    page = browser.new_page()
    page.goto(f'http://127.0.0.1:{server.server_port}/')
    result = page.evaluate(r'''async () => {
      const {createAudioPreloader} = await import('/audio-preload.js');
      async function play(bytes) {
        const url = URL.createObjectURL(new Blob([bytes], {type:'audio/wav'}));
        const audio = new Audio(url);
        try { await audio.play(); } finally { audio.pause(); audio.removeAttribute('src'); audio.load(); URL.revokeObjectURL(url); }
      }
      const results = {};
      for (const kind of ['music', 'radio']) {
        const cold = [], warm = [], preparation = [];
        for (let i = 0; i < 5; i++) {
          let t = performance.now();
          await play(await (await fetch('/p/media')).arrayBuffer());
          cold.push(performance.now() - t);
          const cache = createAudioPreloader({maxBytes: 4096});
          t = performance.now();
          await cache.preload({kind, id:'selected', currentStationId:'selected', url:'/p/media'});
          preparation.push(performance.now() - t);
          t = performance.now();
          const item = cache.take(kind, 'selected');
          if (!item || item.complete || item.bytes.length !== 4096) throw Error('expected partial prefix');
          const rest = await fetch('/p/media', {headers:{Range:'bytes=4096-'}});
          if (rest.status !== 206 || !/^bytes 4096-16043\/16044$/.test(rest.headers.get('content-range'))) throw Error('invalid remainder');
          const tail = new Uint8Array(await rest.arrayBuffer());
          if (tail.length !== 16044 - 4096) throw Error('unexpected length');
          const combined = new Uint8Array(16044);
          combined.set(item.bytes); combined.set(tail, item.bytes.length);
          await play(combined);
          warm.push(performance.now() - t);
        }
        results[kind] = {cold, preparation, warm};
      }
      const radio = createAudioPreloader({maxBytes:4096});
      const ignored = await radio.preload({kind:'radio', id:'current', currentStationId:'current', url:'/p/radio-no-range'});
      if (ignored !== null) throw Error('200 response must not be cached');
      return results;
    }''')
    time.sleep(.3)
    browser.close()
server.shutdown()
if not counts['radio_200_cancelled'] or counts['radio_200_bytes'] >= 256 * 1024:
    raise RuntimeError('200 radio response was not stopped')
if counts['requests'] != 30 or counts['bytes'] != 20 * len(MEDIA):
    raise RuntimeError('Unexpected extra audio requests or bytes')
def stats(values):
    values = sorted(values)
    return {'p50_ms': round(values[2], 1), 'p95_ms': round(values[4], 1)}
summary = {kind: {name: stats(values) for name, values in data.items()} for kind, data in result.items()}
print(json.dumps({'measurement': summary, 'server': counts, 'bytes_per_cold': len(MEDIA), 'bytes_per_warm': len(MEDIA), 'extra_bytes_per_used_preload': (counts['bytes'] - 20 * len(MEDIA)) // 10, 'wasted_bytes_if_unused': 4096, 'boundary': 'five runs per type; same finite synthetic WAV and fixed 120 ms per request; prefix and remainder assembled before Blob playback; radio is not live; no real network, HLS, codecs, or browser cache'}, ensure_ascii=False, indent=2))
