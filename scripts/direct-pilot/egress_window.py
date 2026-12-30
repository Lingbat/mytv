#!/usr/bin/env python3
"""Streaming validator and gate for MyTV desensitized egress window JSONL.

The event stream schema is fixed and contains no free-form labels:

    {"schema":"mytv.egress.v1","window":"w-0123456789ab",
     "layer":"resolver","kind":"control","requests":1,"bytes":128,
     "blocked":0}

Collection is disabled unless MYTV_EGRESS_WINDOW exactly matches the fixed
window identifier format.  This module never opens network connections,
launches browsers, reads credentials, invokes Git, or alters business paths.
A "pass" means only that the supplied input events satisfy this validator's
window rules.  It is not proof of complete observation-point coverage, closed
loop acceptance, or release approval.  The optional host sampler reads only
Linux /proc/net/dev locally; its shared NIC totals are explicitly not
attributable to media or to an egress layer.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Iterable, Mapping, TextIO

SCHEMA = "mytv.egress.v1"
HOST_SAMPLE_SCHEMA = "mytv.egress-host-sample.v1"

WINDOW_RE = re.compile(r"^w-[0-9a-f]{12}\Z", re.ASCII)
EVENT_FIELDS = ("schema", "window", "layer", "kind", "requests", "bytes", "blocked")
EVENT_FIELD_SET = frozenset(EVENT_FIELDS)
LAYERS = ("worker", "lx_bridge", "hghub_bridge", "resolver", "hghub")
LAYER_SET = frozenset(LAYERS)
KINDS = ("media", "control", "unknown")
KIND_SET = frozenset(KINDS)

# Mapping to docs/architecture gate concepts.  ECS host totals and client-side
# observations are intentionally absent: this module must not fabricate them.
GATE_LAYER_MAP = {
    "worker": ("worker",),
    "lx_bridge": ("bridge",),
    "hghub_bridge": ("bridge",),
    "resolver": ("resolver",),
    "hghub": ("hghub",),
}

MAX_LINE_BYTES = 4096
READ_CHUNK_BYTES = 512
PROC_NET_DEV = "/proc/net/dev"
MAX_HOST_SAMPLE_BYTES = 1_048_576
MAX_SAMPLE_INTERVAL_SECONDS = 60.0

_SENSITIVE_TOKENS = frozenset(
    {
        "url",
        "uri",
        "host",
        "hostname",
        "domain",
        "ip",
        "addr",
        "address",
        "path",
        "query",
        "header",
        "headers",
        "cookie",
        "cookies",
        "authorization",
        "auth",
        "token",
        "tokens",
        "secret",
        "secrets",
        "password",
        "passwd",
        "credential",
        "credentials",
        "body",
        "payload",
        "har",
        "referer",
        "referrer",
        "origin",
        "agent",
        "session",
        "signature",
        "signed",
        "label",
        "labels",
        "tag",
        "tags",
    }
)


@dataclass(frozen=True)
class EgressEvent:
    window: str
    layer: str
    kind: str
    requests: int
    bytes: int | None
    blocked: int


@dataclass(frozen=True)
class WindowResult:
    status: str
    window: str | None
    reasons: tuple[str, ...]
    events: tuple[dict[str, Any], ...]
    totals: dict[str, dict[str, dict[str, int | None]]]
    missing_layers: tuple[str, ...]


class _ParseFailure(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class HostSampleError(Exception):
    """Fixed-code host sampler failure without interface or path echo."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _CliArgumentError(Exception):
    pass


class _QuietArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # pragma: no cover - invoked by argparse
        raise _CliArgumentError()


def is_valid_window(value: Any) -> bool:
    return isinstance(value, str) and WINDOW_RE.fullmatch(value) is not None


def read_active_window(environ: Mapping[str, str] | None = None) -> str | None:
    env = os.environ if environ is None else environ
    try:
        value = env.get("MYTV_EGRESS_WINDOW")
    except Exception:
        return None
    return value if is_valid_window(value) else None


def is_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return read_active_window(environ) is not None


def create_event(
    window: Any,
    layer: Any,
    kind: Any = "unknown",
    requests: Any = 1,
    bytes: Any = None,
    blocked: Any = 0,
) -> dict[str, Any] | None:
    """Build an exact seven-field event or return None for invalid input."""
    if not is_valid_window(window):
        return None
    if not isinstance(layer, str) or layer not in LAYER_SET:
        return None
    if not isinstance(kind, str) or kind not in KIND_SET:
        return None
    if type(requests) is not int or requests < 0:
        return None
    if type(blocked) is not int or blocked < 0:
        return None
    if bytes is not None and (type(bytes) is not int or bytes < 0):
        return None
    return {
        "schema": SCHEMA,
        "window": window,
        "layer": layer,
        "kind": kind,
        "requests": requests,
        "bytes": bytes,
        "blocked": blocked,
    }


def serialize_event(event: Mapping[str, Any]) -> str:
    """Serialize one validated event as a compact single JSON line."""
    if not isinstance(event, Mapping) or tuple(event.keys()) != EVENT_FIELDS:
        raise ValueError("invalid_event_fields")
    normalized = create_event(
        event.get("window"),
        event.get("layer"),
        event.get("kind"),
        event.get("requests"),
        event.get("bytes"),
        event.get("blocked"),
    )
    if normalized is None or event.get("schema") != SCHEMA:
        raise ValueError("invalid_event_value")
    return json.dumps(
        normalized,
        ensure_ascii=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def emit_event(
    stream: TextIO,
    *,
    environ: Mapping[str, str] | None,
    layer: str,
    kind: str = "unknown",
    requests: int = 1,
    bytes: int | None = None,
    blocked: int = 0,
) -> bool:
    """Write an event only when the exact window gate is enabled."""
    window = read_active_window(environ)
    if window is None:
        return False
    event = create_event(window, layer, kind, requests, bytes, blocked)
    if event is None:
        return False
    stream.write(serialize_event(event) + "\n")
    return True


def _is_sensitive_key(key: str) -> bool:
    normalized = re.sub(r"[^a-z0-9]+", "_", key.lower()).strip("_")
    if not normalized:
        return False
    if normalized in _SENSITIVE_TOKENS:
        return True
    return bool(set(normalized.split("_")) & _SENSITIVE_TOKENS)


def _pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _ParseFailure("duplicate_field")
        result[key] = value
    return result


def _reject_json_constant(_value: str) -> Any:
    raise _ParseFailure("invalid_number")


def _iter_bounded_lines(
    stream: BinaryIO | TextIO,
    *,
    max_line_bytes: int = MAX_LINE_BYTES,
    chunk_size: int = READ_CHUNK_BYTES,
) -> Iterable[bytes | None]:
    """Yield lines incrementally, using None to mark an overlong line."""
    if max_line_bytes <= 0 or chunk_size <= 0:
        raise ValueError("invalid_stream_bounds")
    buffer = bytearray()
    overlong = False
    while True:
        chunk = stream.read(chunk_size)
        if chunk is None or chunk == b"" or chunk == "":
            break
        if isinstance(chunk, str):
            try:
                data = chunk.encode("utf-8")
            except UnicodeEncodeError:
                yield b"\xff"
                buffer.clear()
                overlong = False
                continue
        elif isinstance(chunk, (bytes, bytearray, memoryview)):
            data = bytes(chunk)
        else:
            raise TypeError("invalid_stream_chunk")
        for byte in data:
            if byte == 0x0A:
                if overlong:
                    yield None
                else:
                    yield bytes(buffer)
                buffer.clear()
                overlong = False
            elif not overlong:
                if len(buffer) >= max_line_bytes:
                    buffer.clear()
                    overlong = True
                else:
                    buffer.append(byte)
    if overlong:
        yield None
    elif buffer:
        yield bytes(buffer)


def parse_event_line(
    line: bytes,
    expected_window: str,
) -> tuple[EgressEvent | None, tuple[str, ...]]:
    """Validate one JSONL record without retaining or echoing raw values."""
    reasons: set[str] = set()
    try:
        text = line.decode("utf-8")
    except UnicodeDecodeError:
        return None, ("invalid_encoding",)
    if not text.strip():
        return None, ("empty_line",)
    try:
        raw = json.loads(
            text,
            object_pairs_hook=_pairs_hook,
            parse_constant=_reject_json_constant,
        )
    except _ParseFailure as exc:
        return None, (exc.code,)
    except (json.JSONDecodeError, RecursionError, ValueError):
        return None, ("invalid_json",)

    if not isinstance(raw, dict):
        return None, ("event_not_object",)

    keys = set(raw.keys())
    extra = keys - EVENT_FIELD_SET
    if extra:
        if any(_is_sensitive_key(key) for key in extra):
            reasons.add("sensitive_field_forbidden")
        if any(not _is_sensitive_key(key) for key in extra):
            reasons.add("unexpected_field")
    if EVENT_FIELD_SET - keys:
        reasons.add("field_missing")
    if reasons:
        return None, tuple(sorted(reasons))

    if raw["schema"] != SCHEMA:
        return None, ("schema_unsupported",)

    raw_window = raw["window"]
    if not is_valid_window(raw_window):
        return None, ("window_invalid",)
    if raw_window != expected_window:
        return None, ("window_mismatch",)

    raw_layer = raw["layer"]
    if not isinstance(raw_layer, str) or raw_layer not in LAYER_SET:
        return None, ("layer_invalid",)

    raw_kind = raw["kind"]
    if not isinstance(raw_kind, str) or raw_kind not in KIND_SET:
        return None, ("kind_invalid",)

    requests = raw["requests"]
    if type(requests) is not int:
        return None, ("count_invalid",)
    if requests < 0:
        return None, ("negative_count",)

    blocked = raw["blocked"]
    if type(blocked) is not int:
        return None, ("count_invalid",)
    if blocked < 0:
        return None, ("negative_count",)

    byte_count = raw["bytes"]
    if byte_count is not None:
        if type(byte_count) is not int:
            return None, ("bytes_invalid",)
        if byte_count < 0:
            return None, ("negative_count",)

    return (
        EgressEvent(
            window=raw_window,
            layer=raw_layer,
            kind=raw_kind,
            requests=requests,
            bytes=byte_count,
            blocked=blocked,
        ),
        (),
    )


def evaluate_stream(
    stream: BinaryIO | TextIO,
    expected_window: str,
) -> WindowResult:
    """Validate supplied events only; pass is never a release/closure verdict."""
    if not is_valid_window(expected_window):
        return WindowResult(
            status="disabled",
            window=None,
            reasons=("egress_window_disabled",),
            events=(),
            totals={},
            missing_layers=LAYERS,
        )

    reasons: set[str] = set()
    totals: dict[str, dict[str, dict[str, int | None]]] = {}
    accepted = 0

    for line in _iter_bounded_lines(stream):
        if line is None:
            reasons.add("line_too_long")
            continue
        event, line_reasons = parse_event_line(line, expected_window)
        if line_reasons:
            reasons.update(line_reasons)
            continue
        if event is None:
            continue
        accepted += 1
        if event.kind == "unknown":
            reasons.add("unknown_kind")
        if event.bytes is None:
            reasons.add("bytes_unknown")
        if event.kind == "media" and (
            event.requests > 0 or (event.bytes is not None and event.bytes > 0)
        ):
            reasons.add("cloud_media_egress")

        layer_totals = totals.setdefault(event.layer, {})
        bucket = layer_totals.get(event.kind)
        if bucket is None:
            layer_totals[event.kind] = {
                "requests": event.requests,
                "bytes": event.bytes,
                "blocked": event.blocked,
            }
        else:
            bucket["requests"] = int(bucket["requests"]) + event.requests
            bucket["blocked"] = int(bucket["blocked"]) + event.blocked
            if bucket["bytes"] is None or event.bytes is None:
                bucket["bytes"] = None
            else:
                bucket["bytes"] = int(bucket["bytes"]) + event.bytes

    if accepted == 0:
        reasons.add("evidence_missing")
    missing_layers = tuple(layer for layer in LAYERS if layer not in totals)
    if missing_layers:
        reasons.add("layer_missing")

    # A compliant window must prove that every required layer observed a
    # successful control transfer.  Zero-count rows or blocked-only attempts
    # cannot prove counter growth, and media rows never contribute to this
    # control self-test.
    for layer in LAYERS:
        control = totals.get(layer, {}).get("control")
        if control is None:
            reasons.add("counter_growth_unverified")
            continue
        control_requests = int(control["requests"])
        control_bytes = control["bytes"]
        if control_requests <= 0 or control_bytes is None or control_bytes <= 0:
            reasons.add("counter_growth_unverified")

    if reasons:
        return WindowResult(
            status="reject",
            window=expected_window,
            reasons=tuple(sorted(reasons)),
            events=(),
            totals=totals,
            missing_layers=missing_layers,
        )

    aggregated: list[dict[str, Any]] = []
    for layer in LAYERS:
        layer_totals = totals.get(layer, {})
        for kind in KINDS:
            bucket = layer_totals.get(kind)
            if bucket is None:
                continue
            event = {
                "schema": SCHEMA,
                "window": expected_window,
                "layer": layer,
                "kind": kind,
                "requests": int(bucket["requests"]),
                "bytes": None if bucket["bytes"] is None else int(bucket["bytes"]),
                "blocked": int(bucket["blocked"]),
            }
            if create_event(
                event["window"],
                event["layer"],
                event["kind"],
                event["requests"],
                event["bytes"],
                event["blocked"],
            ) is None:
                return WindowResult(
                    status="reject",
                    window=expected_window,
                    reasons=("internal_invalid_aggregate",),
                    events=(),
                    totals=totals,
                    missing_layers=missing_layers,
                )
            aggregated.append(event)

    return WindowResult(
        status="pass",
        window=expected_window,
        reasons=(),
        events=tuple(aggregated),
        totals=totals,
        missing_layers=(),
    )


def parse_proc_net_dev(text: str) -> dict[str, tuple[int, int]]:
    """Parse Linux /proc/net/dev and return interface rx/tx byte counters."""
    if not isinstance(text, str):
        raise HostSampleError("host_sample_invalid")
    lines = text.splitlines()
    if (
        len(lines) < 3
        or not lines[0].startswith("Inter-|")
        or not lines[1].lstrip().startswith("face |")
    ):
        raise HostSampleError("host_sample_invalid")
    counters: dict[str, tuple[int, int]] = {}
    for line in lines[2:]:
        if not line.strip():
            continue
        if ":" not in line:
            raise HostSampleError("host_sample_invalid")
        name, rest = line.split(":", 1)
        interface = name.strip()
        fields = rest.split()
        if not interface or interface in counters or len(fields) < 16:
            raise HostSampleError("host_sample_invalid")
        rx_text = fields[0]
        tx_text = fields[8]
        if not rx_text.isdigit() or not tx_text.isdigit():
            raise HostSampleError("host_sample_invalid")
        counters[interface] = (int(rx_text), int(tx_text))
    if not counters:
        raise HostSampleError("host_sample_invalid")
    return counters


def _default_proc_net_dev_reader() -> dict[str, tuple[int, int]]:
    if not sys.platform.startswith("linux"):
        raise HostSampleError("host_sample_unavailable")
    try:
        with open(PROC_NET_DEV, "r", encoding="ascii", errors="strict") as handle:
            text = handle.read(MAX_HOST_SAMPLE_BYTES)
    except (OSError, UnicodeError):
        raise HostSampleError("host_sample_unavailable") from None
    return parse_proc_net_dev(text)


def sample_host_delta(
    interval_seconds: float,
    *,
    snapshot_reader: Any = None,
    sleep_fn: Any = None,
    monotonic_fn: Any = None,
) -> dict[str, int]:
    """Read /proc/net/dev twice and return non-attributable host byte deltas."""
    if isinstance(interval_seconds, bool) or not isinstance(
        interval_seconds, (int, float)
    ):
        raise HostSampleError("invalid_interval")
    interval = float(interval_seconds)
    if (
        not math.isfinite(interval)
        or interval < 0
        or interval > MAX_SAMPLE_INTERVAL_SECONDS
    ):
        raise HostSampleError("invalid_interval")

    reader = _default_proc_net_dev_reader if snapshot_reader is None else snapshot_reader
    sleeper = time.sleep if sleep_fn is None else sleep_fn
    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn

    try:
        before = reader()
    except HostSampleError:
        raise
    except Exception:
        raise HostSampleError("host_sample_unavailable") from None

    try:
        started = monotonic()
        sleeper(interval)
        after = reader()
        finished = monotonic()
    except HostSampleError:
        raise
    except Exception:
        raise HostSampleError("host_sample_unavailable") from None

    if not isinstance(before, dict) or not isinstance(after, dict):
        raise HostSampleError("host_sample_invalid")
    if set(before.keys()) != set(after.keys()):
        raise HostSampleError("host_interface_changed")

    rx_delta = 0
    tx_delta = 0
    for interface, pair in before.items():
        other = after[interface]
        if (
            not isinstance(pair, tuple)
            or not isinstance(other, tuple)
            or len(pair) != 2
            or len(other) != 2
            or any(type(value) is not int or value < 0 for value in pair + other)
        ):
            raise HostSampleError("host_sample_invalid")
        if other[0] < pair[0] or other[1] < pair[1]:
            raise HostSampleError("host_counter_reset")
        rx_delta += other[0] - pair[0]
        tx_delta += other[1] - pair[1]

    elapsed_ms = int(round((finished - started) * 1000))
    if elapsed_ms < 0:
        raise HostSampleError("host_clock_invalid")
    return {
        "rx_bytes": rx_delta,
        "tx_bytes": tx_delta,
        "elapsed_ms": elapsed_ms,
    }


def _run_summarize(
    *,
    input_path: str,
    stdin: TextIO,
    stdout: TextIO,
    stderr: TextIO,
    environ: Mapping[str, str] | None,
) -> int:
    window = read_active_window(environ)
    if window is None:
        stderr.write("egress_window_disabled\n")
        return 2

    if input_path == "-":
        try:
            result = evaluate_stream(stdin, window)
        except (OSError, TypeError, UnicodeError):
            stderr.write("input_unavailable\n")
            return 2
    else:
        try:
            handle = Path(input_path).open("rb")
        except OSError:
            stderr.write("input_unavailable\n")
            return 2
        try:
            with handle:
                result = evaluate_stream(handle, window)
        except (OSError, TypeError, UnicodeError):
            stderr.write("input_unavailable\n")
            return 2

    if result.status == "pass":
        for event in result.events:
            stdout.write(serialize_event(event) + "\n")
        return 0

    for reason in result.reasons:
        stderr.write(reason + "\n")
    return 1


def _run_sample_host(
    *,
    interval_seconds: float,
    stdout: TextIO,
    stderr: TextIO,
    environ: Mapping[str, str] | None,
) -> int:
    window = read_active_window(environ)
    if window is None:
        stderr.write("egress_window_disabled\n")
        return 2
    try:
        result = sample_host_delta(interval_seconds)
    except HostSampleError as exc:
        stderr.write(exc.code + "\n")
        if exc.code in {
            "host_interface_changed",
            "host_counter_reset",
            "host_clock_invalid",
        }:
            return 1
        return 2
    except Exception:
        stderr.write("host_sample_unavailable\n")
        return 2

    payload = {
        "schema": HOST_SAMPLE_SCHEMA,
        "window": window,
        "rx_bytes": result["rx_bytes"],
        "tx_bytes": result["tx_bytes"],
        "elapsed_ms": result["elapsed_ms"],
    }
    stdout.write(
        json.dumps(payload, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        + "\n"
    )
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = _QuietArgumentParser(
        prog="egress_window.py",
        description=(
            "Validate MyTV desensitized egress JSONL for one active window; "
            "optional Linux host NIC sampling is read-only and non-attributable."
        ),
    )
    subparsers = parser.add_subparsers(
        dest="command",
        parser_class=_QuietArgumentParser,
    )

    summarize = subparsers.add_parser(
        "summarize",
        help="stream JSONL and emit fixed-schema per-layer aggregates on pass",
    )
    summarize.add_argument(
        "--input",
        default="-",
        help="JSONL input path, or - for standard input (default)",
    )

    host = subparsers.add_parser(
        "sample-host",
        help="Linux-only read-only /proc/net/dev byte delta sample",
    )
    host.add_argument(
        "--interval",
        default=1.0,
        type=float,
        help="sample interval in seconds, 0 to 60 (default: 1)",
    )
    return parser


def main(
    argv: Iterable[str] | None = None,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
    environ: Mapping[str, str] | None = None,
) -> int:
    input_stdin = sys.stdin if stdin is None else stdin
    output_stdout = sys.stdout if stdout is None else stdout
    output_stderr = sys.stderr if stderr is None else stderr
    args_list = list(sys.argv[1:] if argv is None else argv)
    if not args_list:
        args_list = ["summarize"]

    try:
        args = _build_parser().parse_args(args_list)
    except _CliArgumentError:
        output_stderr.write("invalid_arguments\n")
        return 2

    command = args.command or "summarize"
    if command == "summarize":
        return _run_summarize(
            input_path=args.input,
            stdin=input_stdin,
            stdout=output_stdout,
            stderr=output_stderr,
            environ=environ,
        )
    if command == "sample-host":
        return _run_sample_host(
            interval_seconds=args.interval,
            stdout=output_stdout,
            stderr=output_stderr,
            environ=environ,
        )
    output_stderr.write("invalid_arguments\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
