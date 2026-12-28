"""Offline local process-tree sample; not a production capacity benchmark."""
import json
import os
import subprocess
import threading
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../..'))
proc = subprocess.Popen(['node', 'scripts/media-lab/spider-service.mjs'], cwd=ROOT,
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
peak_kib = 0
running = True

def sample():
    global peak_kib
    while running:
        rows = subprocess.check_output(['ps', '-eo', 'pid=,ppid=,rss='], text=True).splitlines()
        entries = [tuple(map(int, row.split())) for row in rows]
        tree = {proc.pid}
        while True:
            expanded = tree | {pid for pid, parent, _ in entries if parent in tree}
            if expanded == tree:
                break
            tree = expanded
        peak_kib = max(peak_kib, sum(rss for pid, _, rss in entries if pid in tree))
        time.sleep(.05)

thread = threading.Thread(target=sample)
thread.start()
try:
    for engine in ('jvm', 'quickjs'):
        start = time.monotonic()
        # Send only two at a time, so the fixed queue cannot overflow.
        for batch in range(10):
            for n in range(2):
                proc.stdin.write(json.dumps({'id': batch * 2 + n, 'engine': engine, 'op': 'list'}) + '\n')
            proc.stdin.flush()
            for _ in range(2):
                response = json.loads(proc.stdout.readline())
                assert response['ok'], response
        print(f'{engine}: 20 calls, concurrency 2, {time.monotonic() - start:.2f} s')
finally:
    proc.stdin.close()
    proc.wait(timeout=15)
    running = False
    thread.join()
print(f'peak sampled combined process-tree RSS: {peak_kib / 1024:.1f} MiB (50 ms sampling)')
