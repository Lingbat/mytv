"""Offline fixed-fixture contract check: python3 scripts/media-lab/test-spider-contract.py"""
import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[2]
invalid = {"ok": False, "error": {"code": "invalid_request"}}
cases = [
    ("list", '{"op":"list"}', {"ok": True, "data": {
        "items": [{"id": "item-1", "title": "Sample"}],
    }}),
    ("detail", '{"op":"detail","id":"item-1"}', {"ok": True, "data": {
        "id": "item-1", "title": "Sample", "episodes": [
            {"id": "episode-1", "title": "Episode 1"}, {"id": "episode-2", "title": "Episode 2"},
        ],
    }}),
    ("play", '{"op":"play","id":"episode-1"}', {"ok": True, "data": {
        "itemId": "item-1", "episodeId": "episode-1", "lines": [
            {"id": "line-1", "title": "Primary", "target": "fixture:synthetic"},
            {"id": "line-2", "title": "Backup", "target": "fixture:backup"},
        ],
    }}),
    ("missing", '{"op":"detail","id":"missing"}', invalid),
    ("unknown", '{"op":"unknown"}', invalid),
    ("leading_space", ' {"op":"list"}', invalid),
    ("extra_line", '{"op":"list"}\nextra', invalid),
    ("extra_newline", '{"op":"list"}\n', invalid),
    ("oversized", '{"op":"list"}' + ' ' * 300, invalid),
    ("timeout", '{"op":"timeout"}', {"ok": False, "error": {"code": "timeout"}}),
]
engines = {
    "JVM": ["java", "scripts/media-lab/SpiderContract.java"],
    "QuickJS": ["node", "scripts/media-lab/spider-contract.mjs"],
}
for name, command in engines.items():
    outputs = {}
    for key, request, expected in cases:
        result = subprocess.run(command, cwd=root, input=request + "\n", text=True,
                                capture_output=True, check=True, timeout=15)
        actual = json.loads(result.stdout)
        assert actual == expected, (name, key, result.stdout, result.stderr)
        outputs[key] = actual
    subprocess.run(["node", "scripts/media-lab/test-spider-adapter.mjs"], cwd=root,
                   input=json.dumps(outputs), text=True, check=True, timeout=15)
    print(f"{name}: {len(cases)} fixed cases and MyTV data projections passed")
