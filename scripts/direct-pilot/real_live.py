#!/usr/bin/env python3
"""Low-concurrency live probe for six pre-registered official channels.

The CLI accepts no URL or source-path argument. Targets are resolved at runtime
from src/data/default-source.m3u by the registered channel labels below, taking
only the first exact-label HTTPS line with no query string. Results contain no
URLs, hostnames, media, headers, HAR, or raw third-party bodies.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.parse
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import real_browser

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SOURCE = REPO_ROOT / "src/data/default-source.m3u"


@dataclass(frozen=True)
class RegisteredChannel:
    key: str
    channel: str
    kind: str = "hls"


# Pre-registered before any live probe. No addresses are stored in this file.
PRE_REGISTERED: tuple[RegisteredChannel, ...] = (
    RegisteredChannel("cgtn", "CGTN"),
    RegisteredChannel("cgtn_documentary", "CGTN Documentary"),
    RegisteredChannel("zhejiang_tv", "浙江卫视"),
    RegisteredChannel("zhejiang_intl", "浙江国际"),
    RegisteredChannel("zhijiang_doc", "之江纪录"),
    RegisteredChannel("sansha_tv", "三沙卫视"),
)


def _parse_m3u(path: Path) -> dict[str, list[str]]:
    entries: dict[str, list[str]] = {}
    current: str | None = None
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("#EXTINF:"):
            current = line.rsplit(",", 1)[-1].strip()
        elif line and not line.startswith("#") and current:
            entries.setdefault(current, []).append(line)
            current = None
    return entries


def _eligible_https_queryless(url: str) -> bool:
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError:
        return False
    del port
    return (
        parsed.scheme.lower() == "https"
        and bool(parsed.hostname)
        and parsed.username is None
        and parsed.password is None
        and not parsed.query
        and not parsed.fragment
    )


def _resolve_targets(path: Path) -> dict[str, str | None]:
    entries = _parse_m3u(path)
    resolved: dict[str, str | None] = {}
    for item in PRE_REGISTERED:
        matches = [url for url in entries.get(item.channel, []) if _eligible_https_queryless(url)]
        resolved[item.key] = matches[0] if matches else None
    return resolved


def _summary(results: list[dict[str, Any]]) -> dict[str, Any]:
    counts = {
        "ok": 0,
        "partial": 0,
        "not_playable": 0,
        "policy_blocked": 0,
        "network_untested": 0,
        "environment_unavailable": 0,
        "invalid_input": 0,
    }
    for item in results:
        status = str(item.get("status"))
        if status in counts:
            counts[status] += 1
    return {
        "total": len(results),
        "concurrency": 1,
        "status_counts": counts,
        "tested_unplayable": counts["not_playable"] + counts["policy_blocked"],
        "tested_partial": counts["partial"],
        "untested": counts["network_untested"] + counts["environment_unavailable"],
    }


def run(seconds: float = 8.0, source: Path = DEFAULT_SOURCE) -> dict[str, Any]:
    if not (1.0 <= float(seconds) <= real_browser.MAX_SECONDS):
        raise ValueError("seconds must be within 1..30 inclusive")
    targets = _resolve_targets(source)
    results: list[dict[str, Any]] = []
    for item in PRE_REGISTERED:
        url = targets.get(item.key)
        if not url:
            result = real_browser._base_result(
                item.kind,
                float(seconds),
                "policy_blocked",
                "preregistration_unavailable",
            )
        else:
            result = real_browser.probe(url, item.kind, seconds)
        results.append({"key": item.key, "channel": item.channel, **result})
    return {
        "scope": {
            "source": "src/data/default-source.m3u",
            "selection": "pre-registered exact channel label; first HTTPS queryless line",
            "preregistered": [asdict(item) for item in PRE_REGISTERED],
        },
        "summary": _summary(results),
        "results": results,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV pre-registered local live probe")
    parser.add_argument("--list", action="store_true", help="print pre-registered channels only")
    parser.add_argument("--seconds", type=float, default=8.0, help="observation window, 1..30 inclusive")
    args = parser.parse_args(argv)
    if args.list:
        print(
            json.dumps(
                {
                    "source": "src/data/default-source.m3u",
                    "selection": "pre-registered exact channel label; first HTTPS queryless line",
                    "concurrency": 1,
                    "preregistered": [asdict(item) for item in PRE_REGISTERED],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    if not (1.0 <= args.seconds <= real_browser.MAX_SECONDS):
        parser.error("--seconds must be within 1..30 inclusive")
    if not DEFAULT_SOURCE.is_file():
        print(json.dumps({"error": "default_source_missing"}, ensure_ascii=False))
        return 2
    report = run(args.seconds)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
