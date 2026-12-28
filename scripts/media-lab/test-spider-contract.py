"""Offline fixed-fixture contract check: python3 scripts/media-lab/test-spider-contract.py"""
import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[2]
cases = [
    ('{"op":"list"}', {"ok": True, "data": {"items": [{"id": "item-1", "title": "Sample"}]}}),
    ('{"op":"detail","id":"item-1"}', {"ok": True, "data": {"id": "item-1", "episodes": [{"id": "episode-1", "title": "Episode"}]}}),
    ('{"op":"play","id":"episode-1"}', {"ok": True, "data": {"candidate": "fixture:synthetic"}}),
    ('{"op":"detail","id":"missing"}', {"ok": False, "error": {"code": "invalid_request"}}),
    ('{"op":"unknown"}', {"ok": False, "error": {"code": "invalid_request"}}),
    (' {"op":"list"}', {"ok": False, "error": {"code": "invalid_request"}}),
    ('{"op":"list"}\nextra', {"ok": False, "error": {"code": "invalid_request"}}),
    ('{"op":"timeout"}', {"ok": False, "error": {"code": "timeout"}}),
]
engines = {
    "JVM": ["java", "scripts/media-lab/SpiderContract.java"],
    "QuickJS": ["node", "scripts/media-lab/spider-contract.mjs"],
}
for name, command in engines.items():
    for request, expected in cases:
        result = subprocess.run(command, cwd=root, input=request + "\n", text=True,
                                capture_output=True, check=True, timeout=15)
        assert json.loads(result.stdout) == expected, (name, request, result.stdout, result.stderr)
    print(f"{name}: {len(cases)} fixed cases passed")
