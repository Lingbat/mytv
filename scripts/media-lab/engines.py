"""Local first-frame smoke test for native MP4 and an optional local mpegts.js build."""
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.sync_api import sync_playwright

with TemporaryDirectory() as work, sync_playwright() as pw:
    root = Path(work)
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i',
                    'testsrc2=size=320x180:rate=25', '-t', '4', '-an', '-c:v', 'libx264',
                    '-threads', '1', '-profile:v', 'baseline', '-movflags', 'faststart',
                    str(root / 'test.mp4')], check=True)
    for container, filename in [('mpegts', 'test.ts'), ('flv', 'test.flv')]:
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', str(root / 'test.mp4'),
                        '-c', 'copy', '-f', container, str(root / filename)], check=True)
    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
    def serve(route):
        url = route.request.url
        if url == 'https://fixture.invalid/':
            return route.fulfill(content_type='text/html', body='<video muted playsinline></video>')
        for name, mime in [('test.mp4', 'video/mp4'), ('test.ts', 'video/mp2t'), ('test.flv', 'video/x-flv')]:
            if url == 'https://fixture.invalid/' + name:
                return route.fulfill(content_type=mime, path=root / name)
        return route.abort()
    for mode in ['native', 'mpegts', 'flv']:
        page = browser.new_page(service_workers='block')
        page.route('**/*', serve)
        page.goto('https://fixture.invalid/')
        if mode != 'native':
            if not os.getenv('MPEGTS_JS'):
                print('mpegts/flv skipped, set MPEGTS_JS to an audited local bundle')
                break
            page.add_script_tag(path=os.environ['MPEGTS_JS'])
        ms = page.evaluate("""async mode => {
          const v = document.querySelector('video');
          const t = performance.now();
          let player;
          try {
            return await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(Error('frame timeout')), 8000);
              v.requestVideoFrameCallback(() => {clearTimeout(timer); resolve(performance.now()-t)});
              if (mode === 'native') v.src='/test.mp4';
              else {
                const url = location.origin + (mode === 'flv' ? '/test.flv' : '/test.ts');
                player=mpegts.createPlayer({type:mode, url},
                                           {enableWorker:false,enableStashBuffer:false});
                player.attachMediaElement(v);
                player.load();
              }
              v.play().catch(reject);
            });
          } finally { player?.destroy(); }
        }""", mode)
        print(mode, 'first decoded frame (ms)', round(ms, 1))
        page.close()
    browser.close()
