#!/usr/bin/env python3
"""List HTTPS hosts in a supplied HLS playlist. Offline; never fetch or approve."""
import collections
import json
import re
import sys
from urllib.parse import urlsplit

HOST = re.compile(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}')
URI = re.compile(r'(?:[:,])\s*URI="([^"]*)"')
LIMIT = 2 * 1024 * 1024


def inspect_manifest(data):
    if len(data) > LIMIT:
        raise ValueError()
    lines = data.decode("utf-8-sig").splitlines()
    if not lines or lines[0].strip() != "#EXTM3U":
        raise ValueError()
    hosts = collections.Counter()
    relative = rejected = 0
    for line in lines[1:]:
        line = line.strip()
        if not line:
            continue
        for value in URI.findall(line) if line.startswith("#EXT") else ([] if line.startswith("#") else [line]):
            try:
                if "\\" in value or not value or any(ord(c) < 33 for c in value):
                    raise ValueError()
                parsed = urlsplit(value)
                if not parsed.scheme and not parsed.netloc and not value.startswith("//"):
                    relative += 1
                    continue
                host = parsed.hostname or ""
                if (parsed.scheme not in ("", "https") or parsed.port not in (None, 443)
                        or parsed.username is not None or len(host) > 253 or not HOST.fullmatch(host)
                        or host.endswith((".localhost", ".internal", ".local", ".localdomain"))):
                    raise ValueError()
                hosts[host] += 1
            except ValueError:
                rejected += 1
    return {"references": dict(hosts), "relative": relative, "rejected": rejected,
            "requires_review": True}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect_manifest(sys.stdin.buffer.read(LIMIT + 1)), sort_keys=True))
    except (ValueError, OSError):
        sys.exit("Invalid or oversized HLS input")
