#!/usr/bin/env python3
"""Read-only local API smoke check for the reviewed HGhub source registry."""

from __future__ import print_function

import http.client
import json
import os
import re
import socket
import sys
import time


HOST = "127.0.0.1"
PORT = 17896
TOKEN_FILE = "/etc/mytv-hghub/service.env"
USER_ID = "mytv-source-check"
REQUEST_LIMIT = 4096
RESPONSE_LIMIT = 256 * 1024
TIMEOUT_SECONDS = 15
TOKEN_PATTERN = re.compile(r"^[!-~]{32,}\Z")
PROVIDER_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}\Z")
SAFE_422_CODES = set(("host_not_allowed", "dns_failed", "unsafe_address", "unsupported"))


def emit(record):
    """Write one intentionally small, sanitized JSONL record."""
    sys.stdout.write(json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def elapsed_ms(started):
    return int((time.monotonic() - started) * 1000)


def load_token():
    if "HGHUB_TOKEN" in os.environ:
        token = os.environ.get("HGHUB_TOKEN", "")
    else:
        token = ""
        count = 0
        with open(TOKEN_FILE, "r") as stream:
            for line in stream:
                line = line.rstrip("\r\n")
                if line.startswith("HGHUB_TOKEN="):
                    count += 1
                    token = line[len("HGHUB_TOKEN="):]
        if count != 1:
            return None
    if not TOKEN_PATTERN.match(token):
        return None
    return token


def read_limited(response, limit):
    body = response.read(limit + 1)
    if len(body) > limit:
        return None, "response_too_large"
    return body, None


def post_json(token, operation, payload):
    """POST JSON only to the fixed loopback service; never follow redirects."""
    try:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError):
        return None, "invalid_request"
    if len(body) > REQUEST_LIMIT:
        return None, "request_too_large"

    connection = http.client.HTTPConnection(HOST, PORT, timeout=TIMEOUT_SECONDS)
    try:
        connection.request(
            "POST",
            "/v1/" + operation,
            body=body,
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "X-MyTV-User": USER_ID,
                "Accept": "application/json",
                "Connection": "close",
            },
        )
        response = connection.getresponse()
        raw, problem = read_limited(response, RESPONSE_LIMIT)
        if problem:
            return None, problem
        if response.status != 200:
            if response.status == 422 and raw is not None:
                try:
                    error_value = json.loads(raw.decode("utf-8"))
                    error_object = error_value.get("error") if isinstance(error_value, dict) else None
                    code = error_object.get("code") if isinstance(error_object, dict) else None
                    if isinstance(code, str) and code in SAFE_422_CODES:
                        return None, code
                except (UnicodeDecodeError, ValueError):
                    pass
            return None, "http_status_" + str(response.status)
        content_type = response.getheader("Content-Type", "")
        if not content_type.lower().startswith("application/json"):
            return None, "invalid_content_type"
        try:
            value = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None, "invalid_json"
        if not isinstance(value, dict):
            return None, "invalid_response"
        return value, None
    except (socket.timeout, TimeoutError, http.client.HTTPException, OSError, ValueError) as error:
        if isinstance(error, (socket.timeout, TimeoutError)):
            return None, "timeout"
        return None, "transport_error"
    finally:
        connection.close()


def result_object(value, expected):
    if not isinstance(value, dict):
        return None
    if expected == "providers":
        providers = value.get("providers")
        if not isinstance(providers, list):
            return None
        return providers
    if expected == "items":
        items = value.get("items")
        if not isinstance(items, list):
            return None
        return items
    if expected == "resolve":
        if (
            value.get("mode") != "direct"
            or value.get("format") not in ("hls", "progressive")
            or not isinstance(value.get("url"), str)
            or not value.get("url")
        ):
            return None
        return value
    if expected == "detail":
        playlists = value.get("playlists")
        if not isinstance(playlists, list):
            return None
        if not playlists:
            return []
        playlist = playlists[0]
        if not isinstance(playlist, dict) or not isinstance(playlist.get("id"), str) or not playlist.get("id"):
            return None
        episodes = playlist.get("episodes")
        if not isinstance(episodes, list):
            return None
        if not episodes:
            return []
        if (
            not isinstance(episodes[0], dict)
            or not isinstance(episodes[0].get("id"), str)
            or not episodes[0].get("id")
        ):
            return None
        return value
    return value


def stage(provider_index, name, operation, payload, token, expected, provider_id=None):
    started = time.monotonic()
    value, classification = post_json(token, operation, payload)
    if classification:
        record = {
            "type": "stage",
            "provider_index": provider_index,
            "stage": name,
            "status": "failed",
            "classification": classification,
            "duration_ms": elapsed_ms(started),
        }
        if isinstance(provider_id, str) and PROVIDER_PATTERN.match(provider_id):
            record["provider_id"] = provider_id
        emit(record)
        return None, False

    result = result_object(value, expected)
    if result is None:
        classification = "invalid_response"
    elif expected in ("providers", "items", "detail") and not result:
        classification = "empty_data"
    else:
        classification = "ok"
    record = {
        "type": "stage",
        "provider_index": provider_index,
        "stage": name,
        "status": "ok" if classification == "ok" else "failed",
        "classification": classification,
        "duration_ms": elapsed_ms(started),
        "count": len(result) if isinstance(result, list) else None,
    }
    if isinstance(provider_id, str) and PROVIDER_PATTERN.match(provider_id):
        record["provider_id"] = provider_id
    emit(record)
    return result, classification == "ok"


def main():
    started = time.monotonic()
    try:
        token = load_token()
    except (IOError, OSError, UnicodeError):
        token = None
    if token is None:
        emit({
            "type": "stage",
            "stage": "token_config",
            "status": "failed",
            "classification": "token_unavailable",
            "duration_ms": 0,
        })
        emit({
            "type": "total",
            "status": "failed",
            "classification": "token_unavailable",
            "source_count": 0,
            "duration_ms": elapsed_ms(started),
        })
        return 1

    providers, ok = stage(None, "providers", "providers", {}, token, "providers")
    all_ok = ok
    provider_count = len(providers) if isinstance(providers, list) else 0
    if ok:
        for index, provider in enumerate(providers, 1):
            provider_id = provider.get("id") if isinstance(provider, dict) else None
            if not isinstance(provider_id, str) or not PROVIDER_PATTERN.match(provider_id):
                emit({
                    "type": "stage",
                    "provider_index": index,
                    "stage": "provider_entry",
                    "status": "failed",
                    "classification": "invalid_response",
                    "duration_ms": 0,
                })
                all_ok = False
                continue

            home, home_ok = stage(index, "home", "home", {"provider": provider_id}, token, "items", provider_id)
            all_ok = all_ok and home_ok
            if not home_ok:
                continue
            first_item = home[0]
            media_id = first_item.get("id") if isinstance(first_item, dict) else None
            if not isinstance(media_id, str) or not media_id:
                emit({
                    "type": "stage", "provider_index": index, "stage": "detail",
                    "status": "failed", "classification": "invalid_response", "duration_ms": 0,
                    "provider_id": provider_id,
                })
                all_ok = False
                continue

            detail, detail_ok = stage(index, "detail", "detail", {"provider": provider_id, "id": media_id}, token, "detail", provider_id)
            all_ok = all_ok and detail_ok
            if not detail_ok:
                continue
            first_playlist = detail["playlists"][0]
            first_episode = first_playlist["episodes"][0]
            playlist_id = first_playlist["id"]
            episode_id = first_episode["id"]

            _, resolve_ok = stage(
                index,
                "resolve",
                "resolve",
                {"provider": provider_id, "mediaId": media_id, "playlistId": playlist_id, "episodeId": episode_id},
                token,
                "resolve",
                provider_id,
            )
            all_ok = all_ok and resolve_ok

    status = "ok" if all_ok else "failed"
    emit({
        "type": "total",
        "status": status,
        "classification": "ok" if all_ok else "stage_failed",
        "source_count": provider_count,
        "duration_ms": elapsed_ms(started),
    })
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
