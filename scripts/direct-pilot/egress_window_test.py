#!/usr/bin/env python3
"""Synthetic offline tests for scripts/direct-pilot/egress_window.py.

These tests use only local memory streams, temporary files and fixed synthetic
counter snapshots.  They do not import network modules, perform external
requests, read credentials, invoke Git, or touch real media.
"""

from __future__ import annotations

import ast
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import egress_window as ew

WINDOW = "w-0123456789ab"
SENTINEL = "SENTINEL_NEVER_ECHO_9f8e7d"
REPO_ROOT = Path(__file__).resolve().parents[2]

PROC_HEADER = (
    "Inter-|   Receive                                                |  Transmit\n"
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n"
)


def make_event(**overrides: object) -> dict:
    event: dict[str, object] = {
        "schema": ew.SCHEMA,
        "window": WINDOW,
        "layer": "worker",
        "kind": "control",
        "requests": 2,
        "bytes": 128,
        "blocked": 0,
    }
    event.update(overrides)
    return event


def line_for(**overrides: object) -> str:
    return json.dumps(make_event(**overrides), separators=(",", ":"))


def full_stream(*extra_lines: str) -> str:
    lines = [
        line_for(layer=layer, requests=2, bytes=128, blocked=0)
        for layer in ew.LAYERS
    ]
    lines.extend(extra_lines)
    return "\n".join(lines) + "\n"


def stream_bytes(text: str) -> io.BytesIO:
    return io.BytesIO(text.encode("utf-8"))


class GuardedStream:
    """Fails if a caller reads unbounded data in one call."""

    def __init__(self, payload: bytes) -> None:
        self._inner = io.BytesIO(payload)
        self.read_sizes: list[int] = []

    def read(self, size: int = -1) -> bytes:
        if size < 0 or size > ew.READ_CHUNK_BYTES:
            raise AssertionError(f"unbounded_read:{size}")
        self.read_sizes.append(size)
        return self._inner.read(size)


def run_cli(
    argv: list[str],
    *,
    stdin_text: str = "",
    env: dict[str, str] | None = None,
) -> tuple[int, str, str]:
    stdout = io.StringIO()
    stderr = io.StringIO()
    code = ew.main(
        argv,
        stdin=io.StringIO(stdin_text),
        stdout=stdout,
        stderr=stderr,
        environ={} if env is None else env,
    )
    return code, stdout.getvalue(), stderr.getvalue()


class WindowActivationTests(unittest.TestCase):
    def test_default_and_invalid_values_stay_disabled(self) -> None:
        self.assertFalse(ew.is_enabled({}))
        invalid_values = (
            "",
            "w-",
            "W-0123456789ab",
            "w-0123456789AB",
            "w-0123456789a",
            "w-0123456789abc",
            "w-0123456789ag",
            "w-0123456789ab ",
            " w-0123456789ab",
            "w-0123456789ab\n",
            None,
            1,
        )
        for value in invalid_values:
            with self.subTest(value=value):
                env = {} if value is None else {"MYTV_EGRESS_WINDOW": value}
                self.assertIsNone(ew.read_active_window(env))
                self.assertFalse(ew.is_enabled(env))

    def test_exact_lowercase_hex_window_enables(self) -> None:
        env = {"MYTV_EGRESS_WINDOW": WINDOW}
        self.assertTrue(ew.is_enabled(env))
        self.assertEqual(ew.read_active_window(env), WINDOW)

    def test_emit_event_is_silent_by_default_and_exact_when_enabled(self) -> None:
        disabled = io.StringIO()
        self.assertFalse(
            ew.emit_event(
                disabled,
                environ={},
                layer="worker",
                kind="control",
                requests=1,
                bytes=32,
                blocked=0,
            )
        )
        self.assertEqual(disabled.getvalue(), "")

        enabled = io.StringIO()
        self.assertTrue(
            ew.emit_event(
                enabled,
                environ={"MYTV_EGRESS_WINDOW": WINDOW},
                layer="resolver",
                kind="media",
                requests=0,
                bytes=0,
                blocked=1,
            )
        )
        parsed = json.loads(enabled.getvalue())
        self.assertEqual(tuple(parsed.keys()), ew.EVENT_FIELDS)
        self.assertEqual(parsed["window"], WINDOW)
        self.assertEqual(parsed["blocked"], 1)

    def test_invalid_producer_inputs_return_none(self) -> None:
        self.assertIsNone(ew.create_event("bad", "worker", "control", 1, 0, 0))
        self.assertIsNone(ew.create_event(WINDOW, "ecs", "control", 1, 0, 0))
        self.assertIsNone(ew.create_event(WINDOW, "worker", "label", 1, 0, 0))
        self.assertIsNone(ew.create_event(WINDOW, "worker", "control", True, 0, 0))
        self.assertIsNone(ew.create_event(WINDOW, "worker", "control", 1, -1, 0))
        self.assertIsNone(ew.create_event(WINDOW, "worker", "control", 1, 0, 1.0))


class EventValidationTests(unittest.TestCase):
    def test_full_window_aggregates_by_layer_and_kind(self) -> None:
        text = full_stream(
            line_for(layer="worker", kind="media", requests=0, bytes=0, blocked=3),
            line_for(layer="worker", kind="control", requests=1, bytes=32, blocked=0),
            line_for(layer="resolver", kind="media", requests=0, bytes=0, blocked=1),
        )
        result = ew.evaluate_stream(stream_bytes(text), WINDOW)
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.reasons, ())
        self.assertEqual(result.missing_layers, ())
        self.assertEqual(result.totals["worker"]["control"]["requests"], 3)
        self.assertEqual(result.totals["worker"]["control"]["bytes"], 160)
        self.assertEqual(result.totals["worker"]["media"]["blocked"], 3)

        order = [(event["layer"], event["kind"]) for event in result.events]
        self.assertEqual(
            order,
            [
                ("worker", "media"),
                ("worker", "control"),
                ("lx_bridge", "control"),
                ("hghub_bridge", "control"),
                ("resolver", "media"),
                ("resolver", "control"),
                ("hghub", "control"),
            ],
        )
        for event in result.events:
            self.assertEqual(tuple(event.keys()), ew.EVENT_FIELDS)
            self.assertEqual(set(event), ew.EVENT_FIELD_SET)
            self.assertIsInstance(ew.serialize_event(event), str)
            self.assertNotIn("\n", ew.serialize_event(event))

    def test_media_blocked_attempt_is_allowed_with_positive_control_self_test(self) -> None:
        text = full_stream(
            line_for(layer="worker", kind="media", requests=0, bytes=0, blocked=4)
        )
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.totals["worker"]["media"], {"requests": 0, "bytes": 0, "blocked": 4})
        self.assertEqual(result.totals["worker"]["control"], {"requests": 2, "bytes": 128, "blocked": 0})

    def test_all_zero_or_blocked_only_control_is_not_a_valid_self_test(self) -> None:
        cases = (
            ("all_zero", 0),
            ("blocked_only", 3),
        )
        for name, blocked in cases:
            with self.subTest(name=name):
                text = "\n".join(
                    line_for(
                        layer=layer,
                        kind="control",
                        requests=0,
                        bytes=0,
                        blocked=blocked,
                    )
                    for layer in ew.LAYERS
                ) + "\n"
                result = ew.evaluate_stream(io.StringIO(text), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn("counter_growth_unverified", result.reasons)
                self.assertEqual(result.events, ())

        media_only = "\n".join(
            line_for(
                layer=layer,
                kind="media",
                requests=0,
                bytes=0,
                blocked=2,
            )
            for layer in ew.LAYERS
        ) + "\n"
        result = ew.evaluate_stream(io.StringIO(media_only), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("counter_growth_unverified", result.reasons)
        self.assertEqual(result.events, ())

    def test_each_layer_must_show_positive_control_requests_and_bytes(self) -> None:
        for layer in ew.LAYERS:
            variants = (
                ("zero_requests", line_for(layer=layer, kind="control", requests=0, bytes=64, blocked=0)),
                ("zero_bytes", line_for(layer=layer, kind="control", requests=1, bytes=0, blocked=0)),
                ("blocked_only", line_for(layer=layer, kind="control", requests=0, bytes=0, blocked=5)),
                ("media_blocked_only", line_for(layer=layer, kind="media", requests=0, bytes=0, blocked=9)),
            )
            for name, replacement in variants:
                with self.subTest(layer=layer, variant=name):
                    lines = []
                    for required in ew.LAYERS:
                        if required == layer:
                            lines.append(replacement)
                        else:
                            lines.append(
                                line_for(
                                    layer=required,
                                    kind="control",
                                    requests=1,
                                    bytes=64,
                                    blocked=0,
                                )
                            )
                    result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
                    self.assertEqual(result.status, "reject")
                    self.assertIn("counter_growth_unverified", result.reasons)
                    self.assertEqual(result.events, ())

    def test_control_self_test_never_uses_media_counts(self) -> None:
        lines = [
            line_for(layer=layer, kind="control", requests=1, bytes=64, blocked=0)
            for layer in ew.LAYERS
        ]
        worker_index = ew.LAYERS.index("worker")
        lines[worker_index] = line_for(
            layer="worker",
            kind="media",
            requests=1,
            bytes=16,
            blocked=0,
        )
        result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("cloud_media_egress", result.reasons)
        self.assertIn("counter_growth_unverified", result.reasons)
        self.assertEqual(result.events, ())

    def test_mixed_incomplete_bytes_remains_null_and_is_rejected(self) -> None:
        text = full_stream(
            line_for(layer="resolver", kind="control", requests=1, bytes=None, blocked=0),
            line_for(layer="resolver", kind="control", requests=1, bytes=24, blocked=0),
        )
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("bytes_unknown", result.reasons)
        self.assertIn("counter_growth_unverified", result.reasons)
        self.assertIsNone(result.totals["resolver"]["control"]["bytes"])
        self.assertNotEqual(result.totals["resolver"]["control"]["bytes"], 0)
        self.assertEqual(result.events, ())

    def test_nonzero_media_requests_or_bytes_is_rejected(self) -> None:
        cases = (
            {"requests": 1, "bytes": 0},
            {"requests": 0, "bytes": 1},
            {"requests": 2, "bytes": 16},
        )
        for counts in cases:
            with self.subTest(counts=counts):
                text = full_stream(line_for(layer="resolver", kind="media", **counts))
                result = ew.evaluate_stream(io.StringIO(text), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn("cloud_media_egress", result.reasons)
                self.assertEqual(result.events, ())

    def test_only_single_configured_window_is_accepted(self) -> None:
        other = "w-ffffffffffff"
        text = full_stream(line_for(window=other, layer="worker"))
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("window_mismatch", result.reasons)
        self.assertNotIn(other, json.dumps(result.events))
        self.assertEqual(result.window, WINDOW)

    def test_each_missing_layer_rejects_without_zero_fill(self) -> None:
        for missing in ew.LAYERS:
            with self.subTest(layer=missing):
                lines = [line_for(layer=layer) for layer in ew.LAYERS if layer != missing]
                result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn("layer_missing", result.reasons)
                self.assertEqual(result.missing_layers, (missing,))
                self.assertNotIn(missing, result.totals)
                self.assertEqual(result.events, ())

    def test_empty_stream_is_missing_evidence(self) -> None:
        result = ew.evaluate_stream(io.BytesIO(b""), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("evidence_missing", result.reasons)
        self.assertIn("layer_missing", result.reasons)

    def test_unknown_kind_is_rejected(self) -> None:
        text = full_stream(line_for(layer="hghub", kind="unknown", bytes=0))
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("unknown_kind", result.reasons)
        self.assertEqual(result.events, ())

    def test_null_bytes_is_valid_syntax_but_unknown_evidence_and_not_zero(self) -> None:
        text = full_stream(line_for(layer="resolver", bytes=None))
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("bytes_unknown", result.reasons)
        self.assertIsNone(result.totals["resolver"]["control"]["bytes"])
        self.assertNotEqual(result.totals["resolver"]["control"]["bytes"], 0)

    def test_missing_unexpected_and_sensitive_fields_are_rejected_quietly(self) -> None:
        missing = make_event()
        del missing["blocked"]
        result = ew.evaluate_stream(
            io.StringIO(json.dumps(missing, separators=(",", ":")) + "\n"),
            WINDOW,
        )
        self.assertIn("field_missing", result.reasons)

        for key in (
            "url",
            "headers",
            "Authorization",
            "Set-Cookie",
            "token",
            "label",
            "tag",
            "user-agent",
        ):
            with self.subTest(key=key):
                bad = make_event()
                bad[key] = SENTINEL
                result = ew.evaluate_stream(
                    io.StringIO(json.dumps(bad, separators=(",", ":")) + "\n"),
                    WINDOW,
                )
                self.assertIn("sensitive_field_forbidden", result.reasons)
                self.assertNotIn(SENTINEL, json.dumps(result.reasons))
                self.assertNotIn(SENTINEL, json.dumps(result.totals))

        benign = make_event(note=SENTINEL)
        result = ew.evaluate_stream(
            io.StringIO(json.dumps(benign, separators=(",", ":")) + "\n"),
            WINDOW,
        )
        self.assertIn("unexpected_field", result.reasons)
        self.assertNotIn(SENTINEL, json.dumps(result.reasons))

    def test_wrong_types_and_negative_counts_do_not_coerce(self) -> None:
        cases = (
            ({"requests": True}, "count_invalid"),
            ({"requests": False}, "count_invalid"),
            ({"requests": "1"}, "count_invalid"),
            ({"requests": 1.0}, "count_invalid"),
            ({"requests": -1}, "negative_count"),
            ({"blocked": True}, "count_invalid"),
            ({"blocked": -1}, "negative_count"),
            ({"bytes": True}, "bytes_invalid"),
            ({"bytes": False}, "bytes_invalid"),
            ({"bytes": "0"}, "bytes_invalid"),
            ({"bytes": 0.0}, "bytes_invalid"),
            ({"bytes": -2}, "negative_count"),
            ({"schema": 1}, "schema_unsupported"),
            ({"schema": "mytv.egress.v2"}, "schema_unsupported"),
            ({"window": "bad"}, "window_invalid"),
            ({"layer": "ecs"}, "layer_invalid"),
            ({"layer": "client"}, "layer_invalid"),
            ({"kind": "label"}, "kind_invalid"),
        )
        for changes, expected in cases:
            with self.subTest(changes=changes):
                text = line_for(**changes) + "\n"
                result = ew.evaluate_stream(io.StringIO(text), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn(expected, result.reasons)

    def test_malformed_json_numbers_duplicates_and_encoding_do_not_echo(self) -> None:
        cases: list[tuple[bytes, str]] = [
            (b'{"schema":"mytv.egress.v1","requests":NaN}\n', "invalid_number"),
            (b"\xff\xfe\n", "invalid_encoding"),
            (b"[]\n", "event_not_object"),
            ((f'{{"schema":{SENTINEL}}}\n').encode("utf-8"), "invalid_json"),
        ]
        duplicate = (
            '{"schema":"mytv.egress.v1","schema":"mytv.egress.v1",'
            f'"window":"{WINDOW}","layer":"worker","kind":"control",'
            '"requests":1,"bytes":0,"blocked":0}\n'
        ).encode("utf-8")
        cases.append((duplicate, "duplicate_field"))

        for payload, expected in cases:
            with self.subTest(expected=expected):
                result = ew.evaluate_stream(io.BytesIO(payload), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn(expected, result.reasons)
                rendered = json.dumps(
                    {
                        "reasons": result.reasons,
                        "events": result.events,
                        "totals": result.totals,
                        "missing": result.missing_layers,
                        "window": result.window,
                    }
                )
                self.assertNotIn(SENTINEL, rendered)

    def test_blank_overlong_and_unterminated_lines(self) -> None:
        blank = ew.evaluate_stream(io.BytesIO(b"\n"), WINDOW)
        self.assertIn("empty_line", blank.reasons)

        overlong_payload = (SENTINEL + ("x" * (ew.MAX_LINE_BYTES + 10))).encode("utf-8") + b"\n"
        overlong = ew.evaluate_stream(io.BytesIO(overlong_payload), WINDOW)
        self.assertIn("line_too_long", overlong.reasons)
        self.assertNotIn(SENTINEL, json.dumps(overlong.reasons))

        no_trailing_newline = full_stream().rstrip("\n").encode("utf-8")
        result = ew.evaluate_stream(io.BytesIO(no_trailing_newline), WINDOW)
        self.assertEqual(result.status, "pass")

    def test_streaming_reads_are_bounded(self) -> None:
        payload = (full_stream() * 8).encode("utf-8")
        guarded = GuardedStream(payload)
        result = ew.evaluate_stream(guarded, WINDOW)
        self.assertEqual(result.status, "pass")
        self.assertTrue(guarded.read_sizes)
        self.assertTrue(all(0 < size <= ew.READ_CHUNK_BYTES for size in guarded.read_sizes))


class CliTests(unittest.TestCase):
    def test_cli_emits_only_unified_jsonl_on_pass(self) -> None:
        code, stdout, stderr = run_cli(
            ["summarize"],
            stdin_text=full_stream(),
            env={"MYTV_EGRESS_WINDOW": WINDOW},
        )
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        lines = stdout.splitlines()
        self.assertEqual(len(lines), len(ew.LAYERS))
        for line in lines:
            parsed = json.loads(line)
            self.assertEqual(tuple(parsed.keys()), ew.EVENT_FIELDS)
            self.assertEqual(parsed["schema"], ew.SCHEMA)
            self.assertEqual(parsed["window"], WINDOW)

    def test_cli_default_disabled_does_not_read_or_emit_json(self) -> None:
        class RaisingInput:
            def read(self, size: int = -1) -> str:
                raise AssertionError("input_was_read")

        stdout = io.StringIO()
        stderr = io.StringIO()
        code = ew.main(
            ["summarize"],
            stdin=RaisingInput(),
            stdout=stdout,
            stderr=stderr,
            environ={},
        )
        self.assertEqual(code, 2)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "egress_window_disabled\n")

        for invalid in ("bad", WINDOW.upper(), WINDOW + "\n"):
            with self.subTest(invalid=invalid):
                code, stdout, stderr = run_cli(
                    ["summarize"],
                    stdin_text=full_stream(),
                    env={"MYTV_EGRESS_WINDOW": invalid},
                )
                self.assertEqual(code, 2)
                self.assertEqual(stdout, "")
                self.assertEqual(stderr, "egress_window_disabled\n")

    def test_cli_reject_has_no_stdout_and_no_sensitive_echo(self) -> None:
        bad = make_event()
        bad["url"] = SENTINEL
        code, stdout, stderr = run_cli(
            ["summarize"],
            stdin_text=json.dumps(bad, separators=(",", ":")) + "\n",
            env={"MYTV_EGRESS_WINDOW": WINDOW},
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("sensitive_field_forbidden", stderr)
        self.assertNotIn(SENTINEL, stdout + stderr)

    def test_cli_rejects_zero_count_and_blocked_only_self_test(self) -> None:
        stream = "\n".join(
            line_for(layer=layer, kind="control", requests=0, bytes=0, blocked=2)
            for layer in ew.LAYERS
        ) + "\n"
        code, stdout, stderr = run_cli(
            ["summarize"],
            stdin_text=stream,
            env={"MYTV_EGRESS_WINDOW": WINDOW},
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertEqual(stderr, "counter_growth_unverified\n")

    def test_cli_file_input_and_unavailable_error_do_not_echo_path(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            good_path = Path(temp_dir) / "events.jsonl"
            good_path.write_text(full_stream(), encoding="utf-8")
            code, stdout, stderr = run_cli(
                ["summarize", "--input", str(good_path)],
                env={"MYTV_EGRESS_WINDOW": WINDOW},
            )
            self.assertEqual(code, 0)
            self.assertEqual(stderr, "")
            self.assertTrue(stdout.splitlines())

            missing_path = Path(temp_dir) / SENTINEL
            code, stdout, stderr = run_cli(
                ["summarize", "--input", str(missing_path)],
                env={"MYTV_EGRESS_WINDOW": WINDOW},
            )
            self.assertEqual(code, 2)
            self.assertEqual(stdout, "")
            self.assertEqual(stderr, "input_unavailable\n")
            self.assertNotIn(SENTINEL, stderr)

    def test_invalid_arguments_are_fixed_code_only(self) -> None:
        code, stdout, stderr = run_cli([f"--{SENTINEL}"])
        self.assertEqual(code, 2)
        self.assertEqual(stdout, "")
        self.assertEqual(stderr, "invalid_arguments\n")
        self.assertNotIn(SENTINEL, stderr)


class HostSampleTests(unittest.TestCase):
    def test_parse_proc_net_dev_extracts_rx_and_tx_bytes(self) -> None:
        text = (
            PROC_HEADER
            + "    lo: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n"
            + "  eth0: 3000 3 0 0 0 0 0 0 4000 4 0 0 0 0 0 0\n"
        )
        parsed = ew.parse_proc_net_dev(text)
        self.assertEqual(parsed["lo"], (1000, 2000))
        self.assertEqual(parsed["eth0"], (3000, 4000))

    def test_parse_proc_net_dev_rejects_invalid_shapes(self) -> None:
        shallow = "Inter-| x\nface | y\n"
        short_row = PROC_HEADER + "  eth0: 1 2 3\n"
        negative = PROC_HEADER + "  eth0: -1 0 0 0 0 0 0 0 2 0 0 0 0 0 0 0\n"
        duplicate = (
            PROC_HEADER
            + "  eth0: 1 0 0 0 0 0 0 0 2 0 0 0 0 0 0 0\n"
            + "  eth0: 3 0 0 0 0 0 0 0 4 0 0 0 0 0 0 0\n"
        )
        for text in (shallow, short_row, negative, duplicate):
            with self.subTest(text=text[:40]):
                with self.assertRaises(ew.HostSampleError) as raised:
                    ew.parse_proc_net_dev(text)
                self.assertEqual(raised.exception.code, "host_sample_invalid")

    def test_host_delta_sums_all_interfaces_without_names(self) -> None:
        snapshots = iter(
            [
                {"lo": (10, 20), "eth0": (100, 200)},
                {"lo": (12, 25), "eth0": (150, 260)},
            ]
        )
        ticks = iter([10.0, 11.25])
        slept: list[float] = []

        result = ew.sample_host_delta(
            1.25,
            snapshot_reader=lambda: next(snapshots),
            sleep_fn=slept.append,
            monotonic_fn=lambda: next(ticks),
        )
        self.assertEqual(slept, [1.25])
        self.assertEqual(result, {"rx_bytes": 52, "tx_bytes": 65, "elapsed_ms": 1250})
        self.assertNotIn("lo", json.dumps(result))
        self.assertNotIn("eth0", json.dumps(result))

    def test_host_delta_rejects_reset_interface_change_and_bad_interval(self) -> None:
        ticks = iter([1.0, 2.0])
        with self.assertRaises(ew.HostSampleError) as reset:
            ew.sample_host_delta(
                0,
                snapshot_reader=iter(
                    [{"eth0": (10, 10)}, {"eth0": (9, 11)}]
                ).__next__,
                sleep_fn=lambda _seconds: None,
                monotonic_fn=lambda: next(ticks),
            )
        self.assertEqual(reset.exception.code, "host_counter_reset")

        ticks = iter([1.0, 2.0])
        with self.assertRaises(ew.HostSampleError) as changed:
            ew.sample_host_delta(
                0,
                snapshot_reader=iter(
                    [{"eth0": (1, 2)}, {"eth1": (3, 4)}]
                ).__next__,
                sleep_fn=lambda _seconds: None,
                monotonic_fn=lambda: next(ticks),
            )
        self.assertEqual(changed.exception.code, "host_interface_changed")

        for invalid in (-1, 61, float("nan"), float("inf"), True, "1"):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ew.HostSampleError) as raised:
                    ew.sample_host_delta(invalid)
                self.assertEqual(raised.exception.code, "invalid_interval")

    def test_host_sampler_unavailable_and_disabled_fail_closed(self) -> None:
        with mock.patch.object(ew.sys, "platform", "darwin"):
            with self.assertRaises(ew.HostSampleError) as raised:
                ew._default_proc_net_dev_reader()
            self.assertEqual(raised.exception.code, "host_sample_unavailable")

        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(ew, "sample_host_delta") as sampler:
            code = ew.main(
                ["sample-host", "--interval", "0"],
                stdin=io.StringIO(),
                stdout=stdout,
                stderr=stderr,
                environ={},
            )
        self.assertEqual(code, 2)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "egress_window_disabled\n")
        sampler.assert_not_called()

    def test_host_cli_output_is_separate_from_layer_event_schema(self) -> None:
        snapshots = iter(
            [
                {"eth0": (100, 200)},
                {"eth0": (130, 240)},
            ]
        )
        ticks = iter([5.0, 6.0])
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(ew, "_default_proc_net_dev_reader", side_effect=lambda: next(snapshots)), \
             mock.patch.object(ew.time, "sleep", return_value=None), \
             mock.patch.object(ew.time, "monotonic", side_effect=lambda: next(ticks)):
            code = ew.main(
                ["sample-host", "--interval", "1"],
                stdin=io.StringIO(),
                stdout=stdout,
                stderr=stderr,
                environ={"MYTV_EGRESS_WINDOW": WINDOW},
            )
        self.assertEqual(code, 0)
        self.assertEqual(stderr.getvalue(), "")
        parsed = json.loads(stdout.getvalue())
        self.assertEqual(
            tuple(parsed.keys()),
            ("schema", "window", "rx_bytes", "tx_bytes", "elapsed_ms"),
        )
        self.assertEqual(parsed["schema"], ew.HOST_SAMPLE_SCHEMA)
        self.assertNotEqual(parsed["schema"], ew.SCHEMA)
        self.assertEqual(parsed["rx_bytes"], 30)
        self.assertEqual(parsed["tx_bytes"], 40)
        self.assertNotIn("eth0", stdout.getvalue())


class BoundaryAndCompatibilityTests(unittest.TestCase):
    def test_module_has_no_network_or_process_imports(self) -> None:
        source = (Path(__file__).resolve().parent / "egress_window.py").read_text(
            encoding="utf-8"
        )
        tree = ast.parse(source)
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        forbidden = {
            "socket",
            "ssl",
            "http",
            "urllib",
            "requests",
            "httpx",
            "aiohttp",
            "subprocess",
        }
        self.assertFalse(imported & forbidden)
        self.assertNotIn("http://", source)
        self.assertNotIn("https://", source)

    def test_does_not_fabricate_egress_gate_or_ecs_fields(self) -> None:
        result = ew.evaluate_stream(stream_bytes(full_stream()), WINDOW)
        self.assertEqual(result.status, "pass")
        rendered = json.dumps(result.events)
        for forbidden_key in (
            "strict_window",
            "legacy_control",
            "rollback_drill",
            "measurement",
            "counter_self_test",
            "expected",
            "unexpected",
            "origin_observed",
            "legacy_proxy",
            "client",
            "ecs",
            "scope",
            "coverage",
            "closed_loop",
            "release_approved",
            "observation_scope",
            "blind_spots",
        ):
            self.assertNotIn(f'"{forbidden_key}"', rendered)
        self.assertNotIn("ecs", ew.LAYER_SET)
        self.assertNotIn("client", ew.LAYER_SET)
        self.assertNotIn("ecs", ew.GATE_LAYER_MAP.values())
        self.assertEqual(ew.GATE_LAYER_MAP["lx_bridge"], ("bridge",))
        self.assertEqual(ew.GATE_LAYER_MAP["hghub_bridge"], ("bridge",))

    def test_schema_has_only_exact_seven_fields(self) -> None:
        self.assertEqual(
            ew.EVENT_FIELDS,
            ("schema", "window", "layer", "kind", "requests", "bytes", "blocked"),
        )
        self.assertEqual(
            ew.LAYERS,
            ("worker", "lx_bridge", "hghub_bridge", "resolver", "hghub"),
        )
        self.assertEqual(ew.KINDS, ("media", "control", "unknown"))


class NodeProducerCompatibilityTests(unittest.TestCase):
    NODE_PROBE = r"""
        import { existsSync, readFileSync } from "node:fs";
        const WINDOW = "w-0123456789ab";
        const out = {};
        const capture = async (fn) => {
          const original = console.log;
          const lines = [];
          console.log = (...args) => lines.push(args.map(String).join(" "));
          try { await fn(); } finally { console.log = original; }
          return lines;
        };

        const lx = await import("./deploy/lx-bridge/src/egress-telemetry.mjs");
        out.lx_control = (await capture(() => {
          const obs = lx.createBridgeEgressObserver({
            env: { MYTV_EGRESS_WINDOW: WINDOW },
            layer: "lx_bridge",
            request: { url: "https://bridge.example/v1/health" },
            operations: new Set(["health"]),
          });
          obs.markEgress();
          obs.setBytes(48);
          obs.finish();
        }))[0];
        out.lx_media_blocked = (await capture(() => {
          const obs = lx.createBridgeEgressObserver({
            env: { MYTV_EGRESS_WINDOW: WINDOW },
            layer: "lx_bridge",
            request: { url: "https://bridge.example/p/segment.ts" },
            operations: new Set(["health"]),
          });
          obs.finish();
        }))[0];

        const resolver = await import("./services/lx-resolver/egress-observer.mjs");
        const resolverLines = [];
        const resolverObserver = resolver.createEgressObserver({
          env: { MYTV_EGRESS_WINDOW: WINDOW },
          layer: "resolver",
          write: (line) => resolverLines.push(line),
        });
        resolverObserver.emit({ kind: "control", requests: 1, bytes: 64, blocked: 0 });
        resolverObserver.emit({ kind: "control", requests: 1, bytes: null, blocked: 0 });
        resolverObserver.emit({ kind: "media", requests: 0, bytes: 0, blocked: 1 });
        out.resolver_control = resolverLines[0];
        out.resolver_incomplete_control = resolverLines[1];
        out.resolver_media_blocked = resolverLines[2];

        const hghub = await import("./services/hghub/bridge/worker.mjs");
        const makeRequest = (path) => new Request(`https://hghub.internal${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-mytv-user": "synthetic-user" },
          body: "{}",
        });
        const baseEnv = {
          MYTV_EGRESS_WINDOW: WINDOW,
          HGHUB_TOKEN: "s".repeat(32),
        };
        out.hghub_bridge_control = (await capture(async () => {
          await hghub.handleRequest(makeRequest("/v1/health"), {
            ...baseEnv,
            HGHUB_VPC: { fetch: async () => new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }) },
          });
        }))[0];
        out.hghub_bridge_incomplete = (await capture(async () => {
          await hghub.handleRequest(makeRequest("/v1/health"), {
            ...baseEnv,
            HGHUB_VPC: { fetch: async () => { throw new Error("synthetic offline failure"); } },
          });
        }))[0];
        out.hghub_bridge_unknown = (await capture(async () => {
          await hghub.handleRequest(makeRequest("/v1/arbitrary"), {
            ...baseEnv,
            HGHUB_VPC: { fetch: async () => new Response("{}", { status: 200 }) },
          });
        }))[0];

        if (existsSync("./node_modules/esbuild")) {
          const { build } = await import("esbuild");
          const source = readFileSync("./src/worker/lib/pilot-telemetry.ts", "utf8");
          const bundled = await build({
            stdin: {
              contents: source,
              resolveDir: "./src/worker/lib",
              loader: "ts",
              sourcefile: "pilot-telemetry.ts",
            },
            bundle: true,
            write: false,
            format: "esm",
            platform: "node",
            target: "node20",
          });
          const worker = await import(
            "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64")
          );
          const workerLines = [];
          const workerObserver = worker.createEgressObserver({
            env: { MYTV_EGRESS_WINDOW: WINDOW },
            layer: "worker",
            write: (line) => workerLines.push(line),
          });
          workerObserver.emit({ kind: "control", requests: 1, bytes: 32, blocked: 0 });
          workerObserver.block("media");
          out.worker_control = workerLines[0];
          out.worker_media_blocked = workerLines[1];
        }

        process.stdout.write(JSON.stringify(out) + "\n");
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.node = shutil.which("node")
        if not cls.node:
            raise unittest.SkipTest("node runtime unavailable")
        env = os.environ.copy()
        env.pop("MYTV_EGRESS_WINDOW", None)
        proc = subprocess.run(
            [cls.node, "--input-type=module", "--eval", textwrap.dedent(cls.NODE_PROBE)],
            cwd=REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if proc.returncode != 0:
            raise AssertionError(f"node producer probe failed: {proc.stderr.strip()}")
        cls.probe = json.loads(proc.stdout)

    def _assert_exact_event(self, key: str, layer: str, kind: str, requests: int, blocked: int) -> dict:
        line = self.probe[key]
        parsed = json.loads(line)
        self.assertEqual(tuple(parsed.keys()), ew.EVENT_FIELDS)
        event, reasons = ew.parse_event_line(line.encode("utf-8"), WINDOW)
        self.assertEqual(reasons, ())
        self.assertIsNotNone(event)
        self.assertEqual(event.layer, layer)
        self.assertEqual(event.kind, kind)
        self.assertEqual(event.requests, requests)
        self.assertEqual(event.blocked, blocked)
        return parsed

    def test_actual_node_outputs_pass_consumer_validation_and_keep_media_separate(self) -> None:
        control_keys = [
            ("lx_control", "lx_bridge"),
            ("hghub_bridge_control", "hghub_bridge"),
            ("resolver_control", "resolver"),
        ]
        if "worker_control" in self.probe:
            control_keys.append(("worker_control", "worker"))
        for key, layer in control_keys:
            with self.subTest(key=key):
                parsed = self._assert_exact_event(key, layer, "control", 1, 0)
                self.assertIsInstance(parsed["bytes"], int)
                self.assertGreater(parsed["bytes"], 0)

        for key, layer in (
            ("lx_media_blocked", "lx_bridge"),
            ("resolver_media_blocked", "resolver"),
            ("worker_media_blocked", "worker"),
        ):
            if key not in self.probe:
                continue
            with self.subTest(key=key):
                self._assert_exact_event(key, layer, "media", 0, 1)

        lines = [
            self.probe.get(
                "worker_control",
                line_for(layer="worker", kind="control", requests=1, bytes=32, blocked=0),
            ),
            self.probe.get(
                "worker_media_blocked",
                line_for(layer="worker", kind="media", requests=0, bytes=0, blocked=1),
            ),
            self.probe["lx_control"],
            self.probe["lx_media_blocked"],
            self.probe["hghub_bridge_control"],
            self.probe["resolver_control"],
            self.probe["resolver_media_blocked"],
            # The current Go producer cannot emit a positive hghub control
            # self-test yet; that gap is asserted separately below.
            line_for(layer="hghub", kind="control", requests=1, bytes=16, blocked=0),
        ]
        text = "\n".join(lines) + "\n"
        result = ew.evaluate_stream(io.StringIO(text), WINDOW)
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.totals["worker"]["media"], {"requests": 0, "bytes": 0, "blocked": 1})
        self.assertEqual(result.totals["lx_bridge"]["media"], {"requests": 0, "bytes": 0, "blocked": 1})
        self.assertEqual(result.totals["resolver"]["media"], {"requests": 0, "bytes": 0, "blocked": 1})
        for layer in ("worker", "lx_bridge", "hghub_bridge", "resolver"):
            self.assertGreater(result.totals[layer]["control"]["bytes"], 0)

    def test_actual_node_incomplete_bytes_null_is_rejected_not_zero(self) -> None:
        for key, layer in (
            ("resolver_incomplete_control", "resolver"),
            ("hghub_bridge_incomplete", "hghub_bridge"),
        ):
            with self.subTest(key=key):
                parsed = self._assert_exact_event(key, layer, "control", 1, 0)
                self.assertIsNone(parsed["bytes"])
                lines = [
                    line_for(layer=item, kind="control", requests=1, bytes=64, blocked=0)
                    for item in ew.LAYERS
                ]
                lines[ew.LAYERS.index(layer)] = self.probe[key]
                result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
                self.assertEqual(result.status, "reject")
                self.assertIn("bytes_unknown", result.reasons)
                self.assertIn("counter_growth_unverified", result.reasons)
                self.assertIsNone(result.totals[layer]["control"]["bytes"])
                self.assertEqual(result.events, ())

    def test_actual_node_unknown_blocked_event_is_rejected(self) -> None:
        parsed = self._assert_exact_event("hghub_bridge_unknown", "hghub_bridge", "unknown", 0, 1)
        self.assertEqual(parsed["bytes"], 0)
        lines = [
            line_for(layer=item, kind="control", requests=1, bytes=64, blocked=0)
            for item in ew.LAYERS
        ]
        lines[ew.LAYERS.index("hghub_bridge")] = self.probe["hghub_bridge_unknown"]
        result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("unknown_kind", result.reasons)
        self.assertIn("counter_growth_unverified", result.reasons)
        self.assertEqual(result.events, ())


class GoProducerCompatibilityTests(unittest.TestCase):
    GO_PROBE_TEST = r"""
        package main

        import (
            "fmt"
            "io"
            "os"
            "strings"
            "testing"
        )

        func TestEgressWindowGoOutputProbe(t *testing.T) {
            old := os.Stderr
            r, w, err := os.Pipe()
            if err != nil { t.Fatal(err) }
            os.Stderr = w
            emitUnknownEgress()
            _ = w.Close()
            os.Stderr = old
            data, err := io.ReadAll(r)
            _ = r.Close()
            if err != nil { t.Fatal(err) }
            line := strings.TrimSpace(string(data))
            if line == "" { t.Fatal("empty egress probe") }
            fmt.Printf("EGRESS_PROBE_LINE=%s\n", line)
        }
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.go = shutil.which("go")
        if not cls.go:
            raise unittest.SkipTest("go runtime unavailable")
        with tempfile.TemporaryDirectory() as temp_dir:
            temp = Path(temp_dir)
            probe_test = temp / "probe_test.go"
            probe_test.write_text(textwrap.dedent(cls.GO_PROBE_TEST), encoding="utf-8")
            overlay_path = temp / "overlay.json"
            overlay = {
                "Replace": {
                    str(REPO_ROOT / "services" / "hghub" / "zz_egress_window_probe_test.go"): str(probe_test)
                }
            }
            overlay_path.write_text(json.dumps(overlay), encoding="utf-8")
            env = os.environ.copy()
            env.update(
                {
                    "MYTV_EGRESS_WINDOW": WINDOW,
                    "GOTOOLCHAIN": "local",
                    "GOPROXY": "off",
                    "GOSUMDB": "off",
                }
            )
            proc = subprocess.run(
                [
                    cls.go,
                    "test",
                    "-mod=readonly",
                    "-count=1",
                    "-overlay",
                    str(overlay_path),
                    "-run",
                    "^TestEgressWindowGoOutputProbe$",
                    "-v",
                    ".",
                ],
                cwd=REPO_ROOT / "services" / "hghub",
                env=env,
                capture_output=True,
                text=True,
                timeout=90,
                check=False,
            )
        if proc.returncode != 0:
            raise AssertionError(f"go producer probe failed: {proc.stderr.strip()}")
        marker = "EGRESS_PROBE_LINE="
        lines = [line[len(marker):] for line in proc.stdout.splitlines() if line.startswith(marker)]
        if len(lines) != 1:
            raise AssertionError("go producer probe did not emit exactly one event line")
        cls.line = lines[0]

    def test_actual_go_unknown_null_output_is_rejected_by_consumer(self) -> None:
        parsed = json.loads(self.line)
        self.assertEqual(tuple(parsed.keys()), ew.EVENT_FIELDS)
        self.assertEqual(parsed["schema"], ew.SCHEMA)
        self.assertEqual(parsed["window"], WINDOW)
        self.assertEqual(parsed["layer"], "hghub")
        self.assertEqual(parsed["kind"], "unknown")
        self.assertEqual(parsed["requests"], 1)
        self.assertIsNone(parsed["bytes"])
        self.assertEqual(parsed["blocked"], 0)

        event, reasons = ew.parse_event_line(self.line.encode("utf-8"), WINDOW)
        self.assertEqual(reasons, ())
        self.assertIsNotNone(event)
        self.assertEqual(event.kind, "unknown")
        self.assertIsNone(event.bytes)

        lines = [
            line_for(layer=layer, kind="control", requests=1, bytes=64, blocked=0)
            for layer in ew.LAYERS
        ]
        lines[ew.LAYERS.index("hghub")] = self.line
        result = ew.evaluate_stream(io.StringIO("\n".join(lines) + "\n"), WINDOW)
        self.assertEqual(result.status, "reject")
        self.assertIn("unknown_kind", result.reasons)
        self.assertIn("bytes_unknown", result.reasons)
        self.assertIn("counter_growth_unverified", result.reasons)
        self.assertEqual(result.events, ())


if __name__ == "__main__":
    unittest.main()
