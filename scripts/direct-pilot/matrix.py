#!/usr/bin/env python3
"""Isolated local compatibility matrix for MyTV 0.17.2.

This module reads existing local evidence records, materializes a fixed
four-dimensional target matrix and serves two loopback-only views:
ordinary-user failure alternatives and an admin view with evidence details.
It never contacts media sources or production services.
"""
from __future__ import annotations

import html
import json
import re
import secrets
import threading
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

STATUSES = ("passed", "partial", "blocked", "failed", "unknown")
KEY_DIMENSIONS = ("source_version", "content_entry", "device_family", "playback_engine")


@dataclass(frozen=True)
class Terminal:
    id: str
    label: str
    device_family: str
    playback_engine: str


@dataclass(frozen=True)
class SourceRow:
    id: str
    label: str
    source_version: str
    content_entry: str


TERMINALS = (
    Terminal("desktop-mse", "桌面 Chrome · MSE/脚本 HLS", "desktop-chrome", "mse-script-hls"),
    Terminal("desktop-htmlmedia", "桌面 Chrome · HTMLMedia 音频", "desktop-chrome", "html-media"),
    Terminal("safari-ios-native", "Safari / iOS · 原生 HLS", "safari-ios", "native-hls"),
    Terminal("android-pwa", "Android Chrome / PWA 独立窗", "android-chrome-pwa", "unregistered"),
    Terminal("native-official", "原生客户端 / 官方播放器", "native-official", "unregistered"),
)

# Eight pre-registered source/version/content rows, intentionally keeping the
# REAL_CHAIN pilot row separate from the direct public-sample row.
SOURCE_ROWS = (
    SourceRow("live-public", "公开预登记直播", "unregistered", "live"),
    SourceRow("pilot-r1", "本地 v2 pilot 隔离链路", "pilot/r1", "live"),
    SourceRow("maccms", "普通 MacCMS 点播", "unregistered", "vod"),
    SourceRow("music-lx-mf", "音乐 · LX / MusicFree", "unregistered", "music"),
    SourceRow("radio-public", "公开预登记电台", "unregistered", "radio"),
    SourceRow("hpp", "HPP", "unregistered", "hpp"),
    SourceRow("hghub", "HGhub", "unregistered", "hghub"),
    SourceRow("private", "私密来源", "unregistered", "private"),
)

FIXED_DENOMINATOR = len(SOURCE_ROWS) * len(TERMINALS)
PILOT_LIVE_FIXED_DENOMINATOR = 6


class EvidenceError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass
class SampleCounts:
    fixed: int | None = None
    recorded: int | None = None
    passed: int | None = None
    blocked: int | None = None
    failed: int | None = None
    exited: int | None = None
    unrecorded: int | None = None

    def as_dict(self) -> dict[str, int | None]:
        return {
            "fixed": self.fixed,
            "recorded": self.recorded,
            "passed": self.passed,
            "blocked": self.blocked,
            "failed": self.failed,
            "exited": self.exited,
            "unrecorded": self.unrecorded,
        }


@dataclass
class EvidenceRecord:
    id: str
    document: str
    observed_at: datetime | None
    status: str
    reason_code: str
    samples: SampleCounts | None
    detail: str
    time_precision: str = "unknown"


@dataclass
class RawCell:
    status: str = "unknown"
    reason_code: str = "not_tested"
    user_reason: str = "该组合尚无可用采样，无法判断。"
    records: list[EvidenceRecord] = field(default_factory=list)
    samples: SampleCounts | None = None


def _utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return _utc(value).isoformat(timespec="seconds").replace("+00:00", "Z")


def _read_document(path: Path) -> str:
    if not path.is_file():
        raise EvidenceError("document_missing")
    try:
        if path.stat().st_size > 2_000_000:
            raise EvidenceError("document_too_large")
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise EvidenceError("document_read_failed") from exc


def _explicit_time(text: str) -> tuple[datetime | None, str]:
    """Parse only explicit evidence time; never infer from filesystem metadata."""
    full = re.search(r"(?<!\d)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)(?!\w)", text)
    if full:
        try:
            return datetime.strptime(full.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc), "timestamp"
        except ValueError:
            return None, "unknown"
    date_only = re.search(r"(?<!\d)(\d{4}-\d{2}-\d{2})(?![\dT])", text)
    if date_only:
        try:
            # Date-only records use the conservative UTC start of that day.
            return datetime.strptime(date_only.group(1), "%Y-%m-%d").replace(tzinfo=timezone.utc), "date"
        except ValueError:
            return None, "unknown"
    return None, "unknown"


def _section_text(text: str, heading_marker: str) -> str:
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if heading_marker in line), None)
    if start is None:
        raise EvidenceError("section_missing")
    end = len(lines)
    for index in range(start + 1, len(lines)):
        if re.match(r"^#{1,3}\s", lines[index]):
            end = index
            break
    return "\n".join(lines[start:end])


def _clean_cell(value: str) -> str:
    return value.replace("**", "").replace("`", "").strip()


def _extract_table(text: str, marker: str) -> tuple[list[str], list[list[str]]]:
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if marker in line), None)
    if start is None:
        raise EvidenceError("table_marker_missing")
    index = start if lines[start].lstrip().startswith("|") else start + 1
    while index < len(lines) and not lines[index].lstrip().startswith("|"):
        index += 1
    raw: list[str] = []
    while index < len(lines) and lines[index].lstrip().startswith("|"):
        raw.append(lines[index].strip())
        index += 1
    if len(raw) < 2:
        raise EvidenceError("table_missing")

    def split_row(line: str) -> list[str]:
        return [part.strip() for part in line.strip().strip("|").split("|")]

    rows = [split_row(line) for line in raw]
    if not all(re.fullmatch(r":?-{3,}:?", cell) for cell in rows[1]):
        raise EvidenceError("table_separator_invalid")
    header = [_clean_cell(cell) for cell in rows[0]]
    data = [[_clean_cell(cell) for cell in row] for row in rows[2:]]
    if not data or any(len(row) != len(header) for row in data):
        raise EvidenceError("table_shape_invalid")
    return header, data


def _row_key(source: SourceRow, terminal: Terminal) -> str:
    return "|".join((source.source_version, source.content_entry, terminal.device_family, terminal.playback_engine))


def _empty_cells() -> dict[tuple[str, str], RawCell]:
    return {(source.id, terminal.id): RawCell() for source in SOURCE_ROWS for terminal in TERMINALS}


def _source_id_for_review_label(label: str) -> str:
    if "直播" in label:
        return "live-public"
    if "MacCMS" in label:
        return "maccms"
    if "音乐" in label:
        return "music-lx-mf"
    if "电台" in label:
        return "radio-public"
    if label.startswith("HPP"):
        return "hpp"
    if "HGhub" in label:
        return "hghub"
    if "私密" in label:
        return "private"
    raise EvidenceError("review_row_unknown")


def _blocked_reason(source_id: str) -> tuple[str, str, str]:
    if source_id == "music-lx-mf":
        return (
            "resolver_media_probe",
            "该音乐解析链路暂不满足公开匿名直连条件。",
            "解析链路存在云端媒体读取或不可判型请求；本次未调用 LX/MusicFree。",
        )
    details = {
        "hpp": "插件可生成 URL/Header/参数，且播放仍经云端取流，未满足公开匿名直连准入。",
        "hghub": "header/query 容忍与插件宿主出站未受约束，计划级 Origin/CSP 尚未闭环。",
        "private": "依赖 grant/PIN/服务端绑定与撤销，当前匿名直连没有放行路径。",
    }
    return (
        "admission_denied",
        "该来源暂不满足公开匿名直连条件。",
        details.get(source_id, "当前来源未满足公开匿名直连准入。"),
    )


def _parse_review_matrix(document: str, cells: dict[tuple[str, str], RawCell]) -> None:
    headers, rows = _extract_table(document, "## 2. 来源 × 终端首批兼容矩阵")
    if len(headers) != 6 or len(rows) != 7:
        raise EvidenceError("review_matrix_shape_invalid")
    observed_at, time_precision = _explicit_time(document)
    seen: set[str] = set()
    for row in rows:
        source_id = _source_id_for_review_label(row[0])
        if source_id in seen:
            raise EvidenceError("review_matrix_duplicate_source")
        seen.add(source_id)
        for terminal, text in zip(TERMINALS, row[1:]):
            fraction = re.search(r"(?:通过|通過)\s*(\d+)\s*/\s*(\d+)", text)
            if fraction:
                passed, fixed = int(fraction.group(1)), int(fraction.group(2))
                if fixed <= 0 or passed < 0 or passed > fixed:
                    raise EvidenceError("review_fraction_invalid")
                status = "passed" if passed == fixed else "partial"
                reason = "all_samples_passed" if status == "passed" else "sample_partial"
                samples = SampleCounts(fixed=fixed, recorded=fixed, passed=passed, blocked=0, failed=0, exited=0, unrecorded=0)
                user_reason = (
                    f"固定 {fixed} 个样本全部通过。" if status == "passed"
                    else f"固定 {fixed} 个样本中 {passed} 个通过，该组未整体通过。"
                )
                detail = f"验收记录矩阵：通过 {passed}/{fixed}。"
            elif "未测" in text:
                status, reason = "unknown", ("maccms_no_media" if source_id == "maccms" and terminal.id == "desktop-mse" else "not_tested")
                samples = None
                user_reason = "未取得可用的 MacCMS 媒体样本，当前无法判断。" if reason == "maccms_no_media" else "该组合尚无可用采样，无法判断。"
                detail = "既有验收记录明确标记未测；不将静态盘点或目录请求计为媒体样本。"
            elif "阻断" in text:
                status = "blocked"
                reason, user_reason, detail = _blocked_reason(source_id)
                samples = SampleCounts(fixed=0, recorded=0, passed=0, blocked=0, failed=0, exited=0, unrecorded=0)
            else:
                raise EvidenceError("review_cell_unclassified")
            cells[(source_id, terminal.id)] = RawCell(
                status=status,
                reason_code=reason,
                user_reason=user_reason,
                records=[
                    EvidenceRecord(
                        id=f"review.{source_id}.{terminal.id}",
                        document="docs/architecture/real-source-review.md#2",
                        observed_at=observed_at,
                        status=status,
                        reason_code=reason,
                        samples=samples,
                        detail=detail,
                        time_precision=time_precision,
                    )
                ],
                samples=samples,
            )
    if len(seen) != 7:
        raise EvidenceError("review_matrix_sources_incomplete")


def _parse_real_live(document: str) -> dict[str, Any]:
    _headers, rows = _extract_table(document, "### 6.4 最终加固版复验")
    if len(rows) != 6:
        raise EvidenceError("real_live_shape_invalid")
    observed_at, time_precision = _explicit_time(document)
    statuses = [row[1] for row in rows]
    passed = sum(1 for value in statuses if value.startswith("ok /"))
    blocked = sum(1 for value in statuses if value.startswith("policy_blocked /"))
    failed = len(statuses) - passed - blocked
    if passed == 0 and blocked == 0 and failed == 0:
        raise EvidenceError("real_live_status_unclassified")
    return {
        "total": len(statuses),
        "passed": passed,
        "blocked": blocked,
        "failed": failed,
        "observed_at": observed_at,
        "time_precision": time_precision,
    }


def _parse_real_chain(document: str) -> dict[str, Any]:
    _headers, rows = _extract_table(document, "### 5.4 第三轮严格复跑结果")
    if len(rows) != 5:
        raise EvidenceError("real_chain_shape_invalid")
    observed_at, time_precision = _explicit_time(_section_text(document, "### 5.4 第三轮严格复跑结果"))
    statuses = [row[1] for row in rows]
    passed = sum(1 for value in statuses if value.startswith("ok /"))
    failed = len(statuses) - passed
    return {
        "recorded": len(statuses),
        "passed": passed,
        "failed": failed,
        "observed_at": observed_at,
        "time_precision": time_precision,
    }


def _parse_real_audio(document: str) -> dict[str, dict[str, Any]]:
    headers, queue_rows = _extract_table(document, "| 别名 | sourceItemId |")
    if len(queue_rows) != 5 or len(headers) < 5:
        raise EvidenceError("real_audio_queue_invalid")
    second_round = re.search(r"\|\s*第二轮\s*\|\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s*\|", document)
    if second_round:
        try:
            observed_at: datetime | None = datetime.strptime(second_round.group(1), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            time_precision = "timestamp"
        except ValueError:
            observed_at, time_precision = None, "unknown"
    else:
        observed_at, time_precision = None, "unknown"
    queue: dict[str, dict[str, Any]] = {}
    for row in queue_rows:
        alias, kind_text, state = row[0], row[3], row[4]
        if not re.fullmatch(r"R[1-9]", alias) or alias in queue:
            raise EvidenceError("real_audio_alias_invalid")
        if "HLS" in kind_text:
            kind = "hls"
        elif "渐进" in kind_text:
            kind = "progressive"
        else:
            raise EvidenceError("real_audio_kind_invalid")
        queue[alias] = {"kind": kind, "exited": "已退出" in state}

    _outcomes_headers, outcome_rows = _extract_table(document, "### 已有实测数字的离线重判")
    outcomes: dict[str, str] = {}
    for row in outcome_rows:
        alias = row[0]
        if alias not in queue:
            continue  # the separate CC0 control is not part of the radio denominator
        status_text = row[2]
        if status_text.startswith("ok /"):
            outcomes[alias] = "ok"
        elif status_text.startswith("policy_blocked /"):
            outcomes[alias] = "policy_blocked"
        elif status_text.startswith("network_untested /"):
            outcomes[alias] = "network_untested"
        else:
            outcomes[alias] = "other"

    result: dict[str, dict[str, Any]] = {}
    for kind in ("hls", "progressive"):
        aliases = [alias for alias, meta in queue.items() if meta["kind"] == kind]
        fixed = len(aliases)
        exited = sum(1 for alias in aliases if queue[alias]["exited"])
        recorded = sum(1 for alias in aliases if alias in outcomes and not queue[alias]["exited"])
        passed = sum(1 for alias in aliases if outcomes.get(alias) == "ok")
        blocked = sum(1 for alias in aliases if outcomes.get(alias) == "policy_blocked")
        other = sum(1 for alias in aliases if outcomes.get(alias) not in (None, "ok", "policy_blocked"))
        unrecorded = max(0, fixed - recorded - exited)
        if passed == fixed and blocked == other == exited == unrecorded == 0:
            status = "passed"
        elif passed > 0:
            status = "partial"
        elif blocked > 0 or exited > 0:
            status = "blocked"
        elif other > 0:
            status = "failed"
        else:
            status = "unknown"
        sample_bits = []
        for alias in aliases:
            if queue[alias]["exited"]:
                sample_bits.append(f"{alias}=exited")
            else:
                sample_bits.append(f"{alias}={outcomes.get(alias, 'unrecorded')}")
        detail = f"固定 {fixed} 个样本；" + "，".join(sample_bits) + "。"
        result[kind] = {
            "status": status,
            "fixed": fixed,
            "recorded": recorded,
            "passed": passed,
            "blocked": blocked,
            "failed": other,
            "exited": exited,
            "unrecorded": unrecorded,
            "detail": detail,
            "observed_at": observed_at,
            "time_precision": time_precision,
        }
    return result


def _sample_phrase(samples: SampleCounts) -> str:
    parts = [f"固定 {samples.fixed if samples.fixed is not None else '未知'}"]
    if samples.recorded is not None:
        parts.append(f"已记录 {samples.recorded}")
    if samples.passed:
        parts.append(f"通过 {samples.passed}")
    if samples.blocked:
        parts.append(f"策略阻断 {samples.blocked}")
    if samples.failed:
        parts.append(f"失败 {samples.failed}")
    if samples.exited:
        parts.append(f"退出 {samples.exited}")
    if samples.unrecorded:
        parts.append(f"未覆盖 {samples.unrecorded}")
    return "、".join(parts)


def _audio_user_reason(kind: str, item: dict[str, Any], status: str) -> str:
    label = "HLS" if kind == "hls" else "渐进音频"
    if status == "passed":
        return f"固定 {item['fixed']} 个{label}样本全部通过。"
    parts = [f"{item['passed']} 个通过"]
    if item["blocked"]:
        parts.append(f"{item['blocked']} 个被策略阻断")
    if item["failed"]:
        parts.append(f"{item['failed']} 个失败")
    if item["exited"]:
        parts.append(f"{item['exited']} 个退出严格入口")
    if item["unrecorded"]:
        parts.append(f"{item['unrecorded']} 个未记录")
    return f"固定 {item['fixed']} 个{label}样本中，" + "、".join(parts) + "；该组未整体通过。"


def load_matrix_evidence(repo_root: Path) -> tuple[dict[tuple[str, str], RawCell], list[str]]:
    """Read only existing local records; missing/broken records stay unknown."""
    root = Path(repo_root)
    cells = _empty_cells()
    errors: list[str] = []

    review_path = root / "docs/architecture/real-source-review.md"
    live_path = root / "scripts/direct-pilot/REAL_LIVE.md"
    chain_path = root / "scripts/direct-pilot/REAL_CHAIN.md"
    audio_path = root / "scripts/direct-pilot/REAL_AUDIO.md"

    try:
        review_doc = _read_document(review_path)
        _parse_review_matrix(review_doc, cells)
    except EvidenceError as exc:
        errors.append("review_matrix:" + exc.code)

    live: dict[str, Any] | None = None
    try:
        live_doc = _read_document(live_path)
        live = _parse_real_live(live_doc)
    except EvidenceError as exc:
        errors.append("real_live:" + exc.code)

    if live is not None:
        total = live["total"]
        passed, blocked, failed = live["passed"], live["blocked"], live["failed"]
        if passed == total:
            status, reason = "passed", "all_samples_passed"
        elif passed > 0:
            status, reason = "partial", "sample_partial"
        elif blocked > 0:
            status, reason = "blocked", "policy_blocked_sample"
        else:
            status, reason = "failed", "sample_failed"
        samples = SampleCounts(
            fixed=total,
            recorded=total,
            passed=passed,
            blocked=blocked,
            failed=failed,
            exited=0,
            unrecorded=0,
        )
        user_reason = (
            f"固定 {total} 个预登记样本中 {passed} 个通过、{blocked} 个被策略阻断；该组未整体通过。"
            if status != "passed"
            else f"固定 {total} 个预登记样本全部通过。"
        )
        cells[("live-public", "desktop-mse")] = RawCell(
            status=status,
            reason_code=reason,
            user_reason=user_reason,
            records=[
                EvidenceRecord(
                    id="real_live.final_6.4",
                    document="scripts/direct-pilot/REAL_LIVE.md#6.4",
                    observed_at=live["observed_at"],
                    status=status,
                    reason_code=reason,
                    samples=samples,
                    detail=(
                        f"最终加固版单轮 {total} 个预登记样本：{passed} 个 ok、{blocked} 个 policy_blocked、"
                        f"{failed} 个其它失败；加固前 6/6 仅留历史，不计为最终通过。"
                    ),
                    time_precision=live["time_precision"],
                )
            ],
            samples=samples,
        )

    chain: dict[str, Any] | None = None
    try:
        chain_doc = _read_document(chain_path)
        chain = _parse_real_chain(chain_doc)
    except EvidenceError as exc:
        errors.append("real_chain:" + exc.code)

    if chain is not None:
        # The six pre-registered live samples are a registered denominator.
        # Missing or damaged REAL_LIVE.md must never shrink it to the five rows
        # that happened to be recorded by REAL_CHAIN.md.
        group_fixed = PILOT_LIVE_FIXED_DENOMINATOR
        recorded = chain["recorded"]
        passed = chain["passed"]
        failed = chain["failed"]
        if recorded > group_fixed:
            errors.append("real_chain:recorded_exceeds_fixed_denominator")
            chain = None
        else:
            unrecorded = group_fixed - recorded
        if chain is not None:
            if passed == group_fixed and failed == 0 and unrecorded == 0:
                status, reason = "passed", "all_samples_passed"
            elif passed > 0 or failed > 0:
                status, reason = "partial", "partial_coverage" if unrecorded else "sample_partial"
            else:
                status, reason = "failed", "sample_failed"
            samples = SampleCounts(
                fixed=group_fixed,
                recorded=recorded,
                passed=passed,
                blocked=0,
                failed=failed,
                exited=0,
                unrecorded=unrecorded,
            )
            user_reason = (
                f"已测 {recorded} 条中 {passed} 条通过，但固定分母为 {group_fixed}，仍有 {unrecorded} 条未覆盖，不能视为全组通过。"
                if status != "passed"
                else f"固定 {group_fixed} 条全部通过。"
            )
            cells[("pilot-r1", "desktop-mse")] = RawCell(
                status=status,
                reason_code=reason,
                user_reason=user_reason,
                records=[
                    EvidenceRecord(
                        id="real_chain.round3_5.4",
                        document="scripts/direct-pilot/REAL_CHAIN.md#5.4；固定分母见 REAL_LIVE.md#6.4",
                        observed_at=chain["observed_at"],
                        status=status,
                        reason_code=reason,
                        samples=samples,
                        detail=(
                            f"第三轮严格复跑 {passed}/{recorded} 已测通过（固定 pilot/r1 scope=general）；"
                            f"同组固定预登记分母 {group_fixed}，{unrecorded} 条未纳入本轮，按未覆盖处理；前两轮不纳入最终结论。"
                        ),
                        time_precision=chain["time_precision"],
                    )
                ],
                samples=samples,
            )

    audio: dict[str, dict[str, Any]] | None = None
    try:
        audio_doc = _read_document(audio_path)
        audio = _parse_real_audio(audio_doc)
    except EvidenceError as exc:
        errors.append("real_audio:" + exc.code)

    if audio is not None:
        for kind, terminal_id in (("hls", "desktop-mse"), ("progressive", "desktop-htmlmedia")):
            item = audio[kind]
            samples = SampleCounts(
                fixed=item["fixed"],
                recorded=item["recorded"],
                passed=item["passed"],
                blocked=item["blocked"],
                failed=item["failed"],
                exited=item["exited"],
                unrecorded=item["unrecorded"],
            )
            status = item["status"]
            reason = (
                "all_samples_passed" if status == "passed"
                else "sample_partial" if status == "partial"
                else "query_or_policy_blocked" if status == "blocked"
                else "sample_failed" if status == "failed"
                else "not_tested"
            )
            user_reason = _audio_user_reason(kind, item, status)
            cells[("radio-public", terminal_id)] = RawCell(
                status=status,
                reason_code=reason,
                user_reason=user_reason,
                records=[
                    EvidenceRecord(
                        id=f"real_audio.{kind}",
                        document="scripts/direct-pilot/REAL_AUDIO.md#6",
                        observed_at=item["observed_at"],
                        status=status,
                        reason_code=reason,
                        samples=samples,
                        detail=item["detail"],
                        time_precision=item["time_precision"],
                    )
                ],
                samples=samples,
            )

    return cells, errors


def _actions_for(status: str, reason_code: str) -> list[dict[str, str]]:
    if status == "passed":
        return []
    return [
        {"id": "refresh", "label": "重新读取状态"},
        {"id": "reset", "label": "查看全部来源"},
        {"id": "terminal", "label": "更换终端条件"},
        {"id": "support", "label": "查看支持条件"},
    ]


def _materialize(
    evidence: dict[tuple[str, str], RawCell],
    now: datetime,
    ttl: timedelta,
) -> list[dict[str, Any]]:
    now = _utc(now)
    rows: list[dict[str, Any]] = []
    for source in SOURCE_ROWS:
        for terminal in TERMINALS:
            raw = evidence[(source.id, terminal.id)]
            records: list[dict[str, Any]] = []
            any_untimed = False
            any_future = False
            any_expired = False
            observed_candidates: list[datetime] = []
            expires_candidates: list[datetime] = []
            for record in raw.records:
                if record.observed_at is None:
                    observed = expires = None
                    time_state = "untimed"
                    any_untimed = True
                else:
                    observed = _utc(record.observed_at)
                    expires = observed + ttl
                    observed_candidates.append(observed)
                    expires_candidates.append(expires)
                    if observed > now:
                        time_state = "future"
                        any_future = True
                    elif now >= expires:
                        time_state = "expired"
                        any_expired = True
                    else:
                        time_state = "valid"
                records.append(
                    {
                        "id": record.id,
                        "document": record.document,
                        "observed_at": _iso(observed),
                        "expires_at": _iso(expires),
                        "expired": time_state == "expired",
                        "time_state": time_state,
                        "time_precision": record.time_precision,
                        "status": record.status,
                        "reason_code": record.reason_code,
                        "samples": record.samples.as_dict() if record.samples else None,
                        "detail": record.detail,
                    }
                )
            if raw.status == "unknown" or not raw.records:
                effective_status = "unknown"
                reason_code = raw.reason_code if raw.reason_code != "not_tested" else "not_tested"
                user_reason = raw.user_reason
                freshness = "untested" if raw.records else "none"
                effective_samples: SampleCounts | None = raw.samples
            elif any_untimed:
                effective_status = "unknown"
                reason_code = "evidence_time_unknown"
                user_reason = "证据缺少可靠时间，当前按未知处理。"
                freshness = "untimed"
                effective_samples = raw.samples
            elif any_future:
                effective_status = "unknown"
                reason_code = "evidence_time_future"
                user_reason = "证据时间晚于当前本地时钟，当前按未知处理。"
                freshness = "future"
                effective_samples = raw.samples
            elif any_expired:
                effective_status = "unknown"
                reason_code = "evidence_expired"
                user_reason = "证据已超过本地示范有效期，当前按未知处理。"
                freshness = "expired"
                effective_samples = raw.samples
            else:
                effective_status = raw.status
                reason_code = raw.reason_code
                user_reason = raw.user_reason
                freshness = "fresh"
                effective_samples = raw.samples
            rows.append(
                {
                    "row_key": _row_key(source, terminal),
                    "key_parts": {
                        "source_version": source.source_version,
                        "content_entry": source.content_entry,
                        "device_family": terminal.device_family,
                        "playback_engine": terminal.playback_engine,
                    },
                    "source_id": source.id,
                    "source_label": source.label,
                    "terminal_id": terminal.id,
                    "terminal_label": terminal.label,
                    "status": effective_status,
                    "stored_status": raw.status,
                    "reason_code": reason_code,
                    "reason": user_reason,
                    "freshness": freshness,
                    "actions": _actions_for(effective_status, reason_code),
                    "samples": effective_samples.as_dict() if effective_samples else None,
                    "observed_at": _iso(min(observed_candidates)) if observed_candidates and not any_untimed else None,
                    "expires_at": _iso(min(expires_candidates)) if expires_candidates and not any_untimed else None,
                    "evidence": records,
                    "legacy": {
                        "status": "unknown",
                        "sampled": False,
                        "note": "旧路径无真实采样记录；A1–A3 静态基线不计为样本。",
                    },
                }
            )
    return rows


def _pct(value: int, denominator: int) -> float:
    return round((100.0 * value / denominator), 1) if denominator else 0.0


def summarize_rows(rows: list[dict[str, Any]]) -> dict[str, Any]:
    counts = Counter(row["status"] for row in rows)
    status_counts = {status: counts.get(status, 0) for status in STATUSES}
    denominator = len(rows)
    sample_covered = sum(
        1
        for row in rows
        if row["status"] != "unknown" and row["samples"] and (row["samples"].get("recorded") or 0) > 0
    )
    legacy_sampled = sum(1 for row in rows if row["legacy"]["sampled"])
    return {
        "fixed_denominator": denominator,
        "status_counts": status_counts,
        "direct": {
            "sample_covered": sample_covered,
            "sample_coverage_pct": _pct(sample_covered, denominator),
            "passed": status_counts["passed"],
            "passed_pct": _pct(status_counts["passed"], denominator),
            "partial": status_counts["partial"],
            "blocked": status_counts["blocked"],
            "failed": status_counts["failed"],
            "unknown": status_counts["unknown"],
            "unknown_pct": _pct(status_counts["unknown"], denominator),
            "conclusion_known": denominator - status_counts["unknown"],
        },
        "legacy": {
            "denominator": denominator,
            "sampled": legacy_sampled,
            "unknown": denominator - legacy_sampled,
            "coverage_pct": _pct(legacy_sampled, denominator),
            "unknown_pct": _pct(denominator - legacy_sampled, denominator),
        },
    }


def _option_lists() -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    sources = [
        {
            "id": source.id,
            "label": source.label,
            "source_version": source.source_version,
            "content_entry": source.content_entry,
        }
        for source in SOURCE_ROWS
    ]
    terminals = [
        {
            "id": terminal.id,
            "label": terminal.label,
            "device_family": terminal.device_family,
            "playback_engine": terminal.playback_engine,
        }
        for terminal in TERMINALS
    ]
    return sources, terminals


def _public_row(row: dict[str, Any]) -> dict[str, Any]:
    keys = (
        "row_key",
        "key_parts",
        "source_id",
        "source_label",
        "terminal_id",
        "terminal_label",
        "status",
        "reason_code",
        "reason",
        "freshness",
        "actions",
    )
    return {key: row[key] for key in keys}


def build_payload(
    evidence: dict[tuple[str, str], RawCell],
    load_errors: list[str],
    *,
    view: str,
    now: datetime,
    ttl: timedelta,
    source: str = "all",
    terminal: str = "all",
) -> dict[str, Any]:
    if view not in ("public", "admin"):
        raise ValueError("invalid view")
    source_ids = {item.id for item in SOURCE_ROWS}
    terminal_ids = {item.id for item in TERMINALS}
    if source not in source_ids | {"all"}:
        raise ValueError("invalid source filter")
    if terminal not in terminal_ids | {"all"}:
        raise ValueError("invalid terminal filter")
    all_rows = _materialize(evidence, now, ttl)
    selected = [
        row for row in all_rows
        if (source == "all" or row["source_id"] == source)
        and (terminal == "all" or row["terminal_id"] == terminal)
    ]
    sources, terminals = _option_lists()
    payload: dict[str, Any] = {
        "view": view,
        "generated_at": _iso(now),
        "key_dimensions": list(KEY_DIMENSIONS),
        "fixed_denominator": FIXED_DENOMINATOR,
        "policy": {
            "ttl_hours": round(ttl.total_seconds() / 3600.0, 3),
            "local_demo_only": True,
            "expired_effect": "unknown",
            "unknown_time_effect": "unknown",
            "future_time_effect": "unknown",
            "date_only_semantics": "utc_start_of_day",
        },
        "sources": sources,
        "terminals": terminals,
        "summary": summarize_rows(all_rows),
        "filter": {"source": source, "terminal": terminal, "visible_count": len(selected)},
        "rows": selected if view == "admin" else [_public_row(row) for row in selected],
    }
    if view == "admin":
        payload["load_errors"] = list(load_errors)
        payload["notes"] = [
            "固定组合分母为 8 个来源版本/入口行 × 5 个终端配置 = 40；筛选不改变总分母。",
            "单轮样本通过数不等于四维组合覆盖；REAL_CHAIN 第三轮 5/5 仅覆盖固定分母 6 中的 5 条。",
            "旧路径没有真实采样，全部按未知统计；静态 A1–A3 基线不计作样本。",
            "证据超过本地 TTL 后自动降级为未知，仅用于本地隔离示范，不代表生产保留策略。",
            "证据时间只取文档明确时间；仅日期按当天 UTC 00:00 保守起算；无可靠时间或晚于当前时钟均按未知。",
            "文件复制、修改或 touch 不会更新证据时间。",
        ]
    return payload


COMMON_CSS = r"""
:root{color-scheme:light;--bg:#f3f6f2;--panel:#fff;--ink:#18231c;--muted:#56645a;--line:#cbd5cd;--accent:#186a45;--warn:#8a4b08;--danger:#962f2f;--unknown:#5b6360;--focus:#0b5cad}
*{box-sizing:border-box}
html{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
body{margin:0;background:var(--bg);color:var(--ink);line-height:1.5}
.skip{position:absolute;left:10px;top:-60px;background:var(--panel);padding:10px 14px;border:2px solid var(--focus);border-radius:8px;z-index:10}
.skip:focus{top:10px}
.wrap{max-width:1280px;margin:0 auto;padding:16px}
.header-row{display:flex;gap:12px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.header-actions{display:flex;gap:8px;flex-wrap:wrap}
h1{font-size:1.55rem;line-height:1.25;margin:.15rem 0 .4rem}
h2{font-size:1.15rem;margin:0 0 .5rem}
h3{font-size:1rem;margin:0}
p{margin:.45rem 0}
.lede,.muted,small{color:var(--muted)}
.panel,.row-card,.metric,.fallback,.login-panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;box-shadow:0 1px 2px rgba(20,40,30,.04)}
.stack{display:grid;gap:14px}
.summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.metric strong{display:block;font-size:1.15rem}
.metric span{color:var(--muted);font-size:.86rem}
.filters{display:flex;gap:12px;flex-wrap:wrap;align-items:end}
.filters label{display:grid;gap:4px;flex:1 1 220px;min-width:0;font-weight:600}
.filter-group{display:grid;gap:6px;flex:1 1 280px;min-width:0}
.filter-label{font-weight:600}
.chips{display:flex;gap:8px;flex-wrap:wrap;min-width:0}
.chips button[aria-pressed="true"]{background:var(--accent);border-color:var(--accent);color:#fff}
select,input,button{font:inherit;min-height:44px;max-width:100%}
select,input{border:1px solid #97a69b;border-radius:8px;padding:8px 10px;background:#fff;color:var(--ink);width:100%}
button{cursor:pointer;border:1px solid #789080;border-radius:8px;padding:8px 12px;background:#fff;color:var(--ink)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button:disabled{cursor:not-allowed;opacity:.55}
button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible,a:focus-visible,[tabindex="-1"]:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.rows{display:grid;gap:12px}
.row-card{display:grid;gap:8px;min-width:0}
.row-head{display:flex;gap:8px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.row-title{font-weight:700}
.keyline{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem;overflow-wrap:anywhere;color:#33443a;background:#f4f8f4;border:1px solid #dbe4dc;border-radius:6px;padding:4px 6px}
.badges{display:flex;gap:6px;flex-wrap:wrap}
.status,.fresh{display:inline-flex;align-items:center;border-radius:999px;padding:2px 8px;font-size:.8rem;font-weight:700;border:1px solid var(--line);background:#f7faf7;white-space:nowrap}
.status[data-status="passed"]{color:#0b5d36;background:#e7f6ed;border-color:#9bcbb0}
.status[data-status="partial"]{color:#744007;background:#fff4df;border-color:#e1bc80}
.status[data-status="blocked"],.status[data-status="failed"]{color:#7d2525;background:#fff0f0;border-color:#dfaaaa}
.status[data-status="unknown"],.fresh[data-fresh="untested"],.fresh[data-fresh="none"],.fresh[data-fresh="untimed"],.fresh[data-fresh="future"]{color:#4d5552;background:#eff1f0;border-color:#c4cbc7}
.fresh[data-fresh="expired"]{color:#7d2525;background:#fff0f0;border-color:#dfaaaa}
.fresh[data-fresh="fresh"]{color:#0b5d36;background:#e7f6ed;border-color:#9bcbb0}
.fallback{display:grid;gap:10px;border-width:2px;border-color:#c89a55}
.fallback[hidden],.panel[hidden],.login-panel[hidden],#user-app[hidden]{display:none!important}
.fallback h2{margin:0}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin:0;padding:0;list-style:none}
.support-note{background:#f8f5ee;border:1px solid #dfd2b8;border-radius:8px;padding:10px;overflow-wrap:anywhere}
.table-wrap{width:100%;max-width:100%;overflow-x:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px}
.matrix-table{width:100%;border-collapse:collapse;font-size:.9rem}
.matrix-table th,.matrix-table td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.matrix-table th{background:#edf4ee;font-size:.85rem}
.matrix-table tr:last-child td{border-bottom:0}
.matrix-table code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.78rem;overflow-wrap:anywhere}
.matrix-table details{margin-top:4px}
.matrix-table summary{cursor:pointer;font-weight:600;min-height:32px;display:flex;align-items:center}
.evidence-list{margin:6px 0 0;padding-left:18px;display:grid;gap:6px}
.login-panel{max-width:560px;margin:0 auto}
.admin-login{display:grid;gap:8px;border-top:1px solid var(--line);margin-top:14px;padding-top:14px}
.ok-note{color:#0b5d36;font-weight:600}
.error-note{color:var(--danger);font-weight:600}
@media(max-width:760px){
  .matrix-table,.matrix-table thead,.matrix-table tbody,.matrix-table tr,.matrix-table th,.matrix-table td{display:block}
  .matrix-table thead{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
  .matrix-table tr{border:1px solid var(--line);border-radius:10px;padding:8px;margin:10px}
  .matrix-table td{border:0;padding:5px 0;display:grid;grid-template-columns:7.2rem minmax(0,1fr);gap:8px}
  .matrix-table td::before{content:attr(data-label);font-weight:700;color:var(--muted)}
  .table-wrap{background:transparent;border:0;overflow:visible}
}
@media(max-width:420px){
  .wrap{padding:10px}
  .panel,.row-card,.metric,.fallback,.login-panel{padding:11px;border-radius:10px}
  .matrix-table td{grid-template-columns:5.7rem minmax(0,1fr);font-size:.85rem}
  h1{font-size:1.3rem}
}
"""

COMMON_JS = r"""
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
function node(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') el.textContent = String(value);
    else if (key === 'className') el.className = String(value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}
async function api(path, options = {}) {
  const opts = {credentials: 'same-origin', cache: 'no-store', ...options};
  opts.headers = {...(options.headers || {})};
  if (opts.body && !opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
  const response = await fetch(path, opts);
  let data = {};
  try { data = await response.json(); } catch (_) {}
  if (!response.ok) {
    const error = new Error('request_failed');
    error.status = response.status;
    error.code = data && data.error ? data.error : 'request_failed';
    throw error;
  }
  return data;
}
async function postJson(path, body, csrf) {
  return api(path, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Matrix-CSRF': csrf},
    body: JSON.stringify(body),
  });
}
function statusLabel(status) {
  return ({passed: '通过', partial: '部分覆盖', blocked: '阻断', failed: '失败', unknown: '未知'})[status] || '未知';
}
function freshnessLabel(freshness) {
  return ({
    fresh: '证据有效', expired: '证据已过期', untimed: '时间未知', future: '时间在未来',
    untested: '未测', none: '无记录'
  })[freshness] || '未知';
}
function buildFilterChips(container, options, currentValue, onPick) {
  const items = [{id: 'all', label: '全部'}, ...options];
  container.replaceChildren(...items.map((item) => node('button', {
    type: 'button',
    dataset: {filterValue: item.id},
    'aria-pressed': item.id === currentValue ? 'true' : 'false',
    text: item.label,
    onclick: () => onPick(item.id),
  })));
}
function updateFilterChips(container, currentValue) {
  for (const button of $$('button[data-filter-value]', container)) {
    button.setAttribute('aria-pressed', button.dataset.filterValue === currentValue ? 'true' : 'false');
  }
}
function summaryCards(payload, admin) {
  const s = payload.summary, d = s.direct, l = s.legacy, n = s.fixed_denominator;
  const cards = [
    ['固定分母', `${n} 个组合`, '8 行 × 5 终端'],
    ['直连采样覆盖', `${d.sample_covered} / ${n}`, `${d.sample_coverage_pct}% 固定组合`],
    ['直连全组通过', `${d.passed} / ${n}`, `${d.partial} 部分覆盖 · ${d.blocked} 阻断`],
    ['未知组合', `${d.unknown} / ${n}`, `${d.unknown_pct}% 固定组合`],
    ['旧路径采样', `${l.sampled} / ${n}`, '无采样，按未知'],
    ['旧路径未知', `${l.unknown} / ${n}`, '静态基线不计样本'],
  ];
  if (admin) cards.push(['直连已有结论', `${d.conclusion_known} / ${n}`, '非未知的组合']);
  return cards.map(([label, value, note]) => node('div', {className: 'metric'},
    node('span', {text: label}), node('strong', {text: value}), node('span', {text: note})));
}
"""

USER_JS = r"""
let session = {role: 'anonymous', csrf: ''};
let matrix = null;
let filters = {source: 'all', terminal: 'all'};
let selected = new Map();
let activeKey = null;
let activeReturnFocus = null;
let filterChipsBuilt = false;

function setLoginVisible(visible, message = '') {
  $('#login-panel').hidden = !visible;
  $('#user-app').hidden = visible;
  $('#login-error').textContent = message;
}
function ensureFilterChips() {
  if (!filterChipsBuilt) {
    buildFilterChips($('#filter-source'), matrix.sources, filters.source, async (value) => {
      filters.source = value;
      hideFallback(false);
      await loadMatrix();
    });
    buildFilterChips($('#filter-terminal'), matrix.terminals, filters.terminal, async (value) => {
      filters.terminal = value;
      hideFallback(false);
      await loadMatrix();
    });
    filterChipsBuilt = true;
  } else {
    updateFilterChips($('#filter-source'), filters.source);
    updateFilterChips($('#filter-terminal'), filters.terminal);
  }
}
function renderSummary() {
  const target = $('#summary-grid');
  target.replaceChildren(...summaryCards(matrix, false));
}
function renderRows() {
  const target = $('#matrix-rows');
  selected = new Map(matrix.rows.map((row) => [row.row_key, row]));
  target.replaceChildren();
  if (!matrix.rows.length) {
    target.append(node('p', {className: 'panel', text: '当前筛选没有组合。请更换来源或终端条件。'}));
  }
  for (const row of matrix.rows) {
    const card = node('article', {className: 'row-card', dataset: {matrixRow: row.row_key, status: row.status}},
      node('div', {className: 'row-head'},
        node('div', {},
          node('div', {className: 'row-title', text: `${row.source_label} · ${row.terminal_label}`}),
          node('div', {className: 'keyline', text: row.row_key}),
        ),
        node('div', {className: 'badges'},
          node('span', {className: 'status', dataset: {status: row.status}, text: statusLabel(row.status)}),
          node('span', {className: 'fresh', dataset: {fresh: row.freshness}, text: freshnessLabel(row.freshness)}),
        ),
      ),
      node('p', {className: 'muted', text: row.reason}),
    );
    if (row.status !== 'passed') {
      card.append(node('div', {},
        node('button', {
          type: 'button',
          dataset: {helpKey: row.row_key},
          'aria-label': `查看 ${row.source_label} 与 ${row.terminal_label} 的替代操作`,
          text: '查看失败替代操作',
        }),
      ));
    }
    target.append(card);
  }
  $('#visible-count').textContent = `当前显示 ${matrix.filter.visible_count} 个组合；固定分母始终为 ${matrix.fixed_denominator}。`;
  if (activeKey && selected.has(activeKey)) renderFallback(activeKey, false);
  else hideFallback(false);
}
function renderFallback(key, shouldFocus = true) {
  const row = selected.get(key);
  if (!row) return hideFallback(false);
  activeKey = key;
  $('#fallback-key').textContent = `${row.source_label} · ${row.terminal_label} | ${row.row_key}`;
  $('#fallback-status').textContent = '';
  $('#fallback-reason').textContent = `${statusLabel(row.status)}：${row.reason}`;
  $('#fallback-support').hidden = true;
  const list = $('#fallback-actions');
  list.replaceChildren();
  for (const action of row.actions) {
    list.append(node('li', {}, node('button', {type: 'button', dataset: {fallbackAction: action.id}, text: action.label})));
  }
  $('#fallback-panel').hidden = false;
  if (shouldFocus) $('#fallback-title').focus();
}
function hideFallback(restoreFocus = true) {
  const panel = $('#fallback-panel');
  const wasOpen = !panel.hidden;
  panel.hidden = true;
  const key = activeKey;
  activeKey = null;
  if (restoreFocus && wasOpen) {
    const returnButton = activeReturnFocus;
    if (returnButton && returnButton.isConnected) returnButton.focus();
    else if (key) {
      const row = $$('[data-matrix-row]').find((item) => item.dataset.matrixRow === key);
      row?.querySelector('[data-help-key]')?.focus();
    }
  }
}
async function loadMatrix() {
  const query = new URLSearchParams({source: filters.source, terminal: filters.terminal});
  try {
    matrix = await api('/api/public/matrix?' + query.toString());
  } catch (error) {
    if (error.status === 401) return showLogin('会话已结束，请重新选择查看身份。');
    throw error;
  }
  renderSummary();
  renderRows();
  ensureFilterChips();
}
function showLogin(message = '') {
  matrix = null;
  activeKey = null;
  setLoginVisible(true, message);
  $('#login-panel').hidden = false;
  $('[data-login-user]').focus();
}
async function init() {
  session = await api('/api/session');
  $('#login-panel').hidden = false;
  $('#user-app').hidden = true;
  if (session.role === 'user' || session.role === 'admin') {
    setLoginVisible(false);
    await loadMatrix();
    $('[data-admin-link]').hidden = session.role !== 'admin';
  }
}
$('[data-login-user]').addEventListener('click', async () => {
  try {
    session = await postJson('/api/session', {role: 'user'}, session.csrf);
    setLoginVisible(false);
    await loadMatrix();
    $('h1').focus?.();
  } catch (_) { $('#login-error').textContent = '登录失败，请重试。'; }
});
$('[data-login-admin-form]').addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = $('[data-admin-token]').value.trim();
  if (!token) { $('#login-error').textContent = '请输入管理员本地口令。'; return; }
  try {
    await postJson('/api/session', {role: 'admin', token}, session.csrf);
    window.location.assign('/admin');
  } catch (_) { $('#login-error').textContent = '口令无效或登录被拒绝。'; }
});
$('#matrix-rows').addEventListener('click', (event) => {
  const button = event.target.closest('[data-help-key]');
  if (!button) return;
  activeReturnFocus = button;
  renderFallback(button.dataset.helpKey, true);
});
$('#fallback-actions').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-fallback-action]');
  if (!button || !activeKey) return;
  const action = button.dataset.fallbackAction;
  if (action === 'refresh') {
    await loadMatrix();
    $('#fallback-status').textContent = '状态已重新读取；本操作未发起任何媒体请求。';
    $('#fallback-title').focus();
  } else if (action === 'reset') {
    filters = {source: 'all', terminal: 'all'};
    hideFallback(false);
    await loadMatrix();
    $('#filter-source button')?.focus();
  } else if (action === 'terminal') {
    $('#filter-terminal button')?.focus();
    $('#fallback-status').textContent = '已聚焦终端筛选，可使用 Tab 与 Enter 更换条件。';
  } else if (action === 'support') {
    const note = $('#fallback-support');
    note.hidden = !note.hidden;
    if (!note.hidden) {
      note.textContent = '支持条件：公开匿名 HTTPS、无额外请求头或凭据、无重定向到未准入主机，且终端支持相应格式。严格直连失败时不会自动回退旧代理。';
    }
  }
});
$('[data-fallback-close]').addEventListener('click', () => hideFallback(true));
$('[data-logout]').addEventListener('click', async () => {
  try { await postJson('/api/session/logout', {}, session.csrf); } catch (_) {}
  window.location.assign('/');
});
init().catch(() => showLogin('无法读取本地矩阵状态，请刷新重试。'));
"""

ADMIN_JS = r"""
let session = {role: 'anonymous', csrf: ''};
let matrix = null;
let filters = {source: 'all', terminal: 'all'};
let adminChipsBuilt = false;

function sampleText(samples) {
  if (!samples) return '无样本记录';
  const bits = [];
  if (samples.fixed !== null && samples.fixed !== undefined) bits.push(`固定 ${samples.fixed}`);
  if (samples.recorded !== null && samples.recorded !== undefined) bits.push(`已记录 ${samples.recorded}`);
  if (samples.passed) bits.push(`通过 ${samples.passed}`);
  if (samples.blocked) bits.push(`阻断 ${samples.blocked}`);
  if (samples.failed) bits.push(`失败 ${samples.failed}`);
  if (samples.exited) bits.push(`退出 ${samples.exited}`);
  if (samples.unrecorded) bits.push(`未覆盖 ${samples.unrecorded}`);
  return bits.join(' / ') || '无样本记录';
}
function evidenceNode(row) {
  const list = node('ul', {className: 'evidence-list'});
  for (const item of row.evidence) {
    const timeState = ({
      valid: '有效', expired: '已过期，按未知', untimed: '无可靠时间，按未知', future: '时间在未来，按未知'
    })[item.time_state] || '时间未知，按未知';
    const precision = item.time_precision === 'date' ? '（仅日期，按 UTC 00:00 保守起算）'
      : item.time_precision === 'timestamp' ? '（文档明确时间）' : '（时间未知）';
    const detail = node('li', {},
      node('div', {}, node('strong', {text: item.document}), ' — ', node('span', {text: timeState})),
      node('div', {text: item.observed_at ? `记录 ${item.observed_at}${precision} / 失效 ${item.expires_at || '无'}` : `无可靠证据时间${precision}`}),
      node('div', {text: `原状态 ${statusLabel(item.status)}；${sampleText(item.samples)}`}),
      node('div', {className: 'muted', text: item.detail || ''}),
    );
    list.append(detail);
  }
  if (!row.evidence.length) list.append(node('li', {text: '尚无可核对记录。'}));
  list.append(node('li', {className: 'muted', text: `旧路径：${row.legacy.note}`}));
  return node('details', {dataset: {evidence: '1'}},
    node('summary', {text: '证据明细与失效'}),
    list,
  );
}
function renderSummary() {
  $('#summary-grid').replaceChildren(...summaryCards(matrix, true));
}
function ensureAdminChips() {
  if (!adminChipsBuilt) {
    buildFilterChips($('#admin-filter-source'), matrix.sources, filters.source, async (value) => {
      filters.source = value;
      await loadAdmin();
    });
    buildFilterChips($('#admin-filter-terminal'), matrix.terminals, filters.terminal, async (value) => {
      filters.terminal = value;
      await loadAdmin();
    });
    adminChipsBuilt = true;
  } else {
    updateFilterChips($('#admin-filter-source'), filters.source);
    updateFilterChips($('#admin-filter-terminal'), filters.terminal);
  }
}
function renderTable() {
  const body = $('#admin-rows');
  body.replaceChildren();
  for (const row of matrix.rows) {
    const keyCell = node('td', {'data-label': '四维行键'},
      node('strong', {text: `${row.source_label} · ${row.terminal_label}`}),
      node('div', {className: 'keyline', text: row.row_key}),
      node('div', {className: 'muted', text: `来源版本 ${row.key_parts.source_version} / 入口 ${row.key_parts.content_entry} / 设备族 ${row.key_parts.device_family} / 内核 ${row.key_parts.playback_engine}`}),
    );
    const statusCell = node('td', {'data-label': '状态'},
      node('span', {className: 'status', dataset: {status: row.status}, text: statusLabel(row.status)}),
      ' ',
      node('span', {className: 'fresh', dataset: {fresh: row.freshness}, text: freshnessLabel(row.freshness)}),
      row.stored_status !== row.status
        ? node('div', {className: 'error-note', text: `当前不采用原记录 ${statusLabel(row.stored_status)}`})
        : null,
    );
    const reasonCell = node('td', {'data-label': '原因'},
      node('div', {text: row.reason}),
      node('small', {text: row.reason_code}),
    );
    const samplesCell = node('td', {'data-label': '样本计数'}, node('div', {text: sampleText(row.samples)}));
    const timeCell = node('td', {'data-label': '证据时间/失效'},
      row.observed_at ? node('div', {text: `记录 ${row.observed_at}`}) : node('div', {text: '无记录'}),
      row.expires_at ? node('div', {text: `失效 ${row.expires_at}`}) : null,
    );
    const detailCell = node('td', {'data-label': '管理员详情'}, evidenceNode(row));
    body.append(node('tr', {dataset: {matrixRow: row.row_key, status: row.status}},
      keyCell, statusCell, reasonCell, samplesCell, timeCell, detailCell));
  }
  if (!matrix.rows.length) {
    body.append(node('tr', {}, node('td', {colspan: '6', text: '当前筛选没有组合。'})));
  }
  $('#visible-count').textContent = `当前显示 ${matrix.filter.visible_count} 行；固定分母 ${matrix.fixed_denominator}，筛选不改变总分母。`;
}
async function loadAdmin() {
  const query = new URLSearchParams({source: filters.source, terminal: filters.terminal});
  try {
    matrix = await api('/api/admin/matrix?' + query.toString());
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      $('#admin-error').textContent = '需要管理员权限。请回到首页使用本地管理员口令登录。';
      $('#admin-error').hidden = false;
      $('#admin-content').hidden = true;
      return;
    }
    throw error;
  }
  $('#admin-content').hidden = false;
  $('#admin-error').hidden = true;
  renderSummary();
  renderTable();
  ensureAdminChips();
}
async function initAdmin() {
  session = await api('/api/session');
  if (session.role !== 'admin') {
    $('#admin-error').textContent = '需要管理员权限。请回到首页使用本地管理员口令登录。';
    $('#admin-error').hidden = false;
    $('#admin-content').hidden = true;
    return;
  }
  await loadAdmin();
  if (matrix.load_errors.length) {
    $('#load-warning').textContent = `部分证据读取失败，相关组合保持未知：${matrix.load_errors.join('、')}`;
    $('#load-warning').hidden = false;
  }
}
$('[data-admin-logout]').addEventListener('click', async () => {
  try { await postJson('/api/session/logout', {}, session.csrf); } catch (_) {}
  window.location.assign('/');
});
initAdmin().catch(() => {
  $('#admin-error').textContent = '无法读取管理员矩阵状态。';
  $('#admin-error').hidden = false;
  $('#admin-content').hidden = true;
});
"""

USER_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MyTV 0.17.2 兼容矩阵 · 普通用户</title><style nonce="__NONCE__">__CSS__</style></head>
<body>
<a class="skip" href="#main">跳到主要内容</a>
<main id="main" class="wrap stack" tabindex="-1">
  <header>
    <h1 tabindex="-1">MyTV 0.17.2 兼容矩阵</h1>
    <p class="lede">本地隔离查看页。仅展示已有记录摘要与失败替代操作，不连接媒体来源，不展示管理员证据详情。</p>
  </header>
  <section id="login-panel" class="login-panel stack" aria-labelledby="login-title">
    <h2 id="login-title">选择查看身份</h2>
    <p class="muted">普通用户可查看固定分母、未知项和失败替代操作；管理员需要本地启动时打印的口令。</p>
    <div><button type="button" class="primary" data-login-user>以普通用户继续</button></div>
    <p id="login-error" class="error-note" role="status" aria-live="polite"></p>
    <form class="admin-login" data-login-admin-form>
      <label for="admin-token">管理员本地口令</label>
      <input id="admin-token" name="token" type="password" autocomplete="off" data-admin-token>
      <div><button type="submit" data-login-admin-submit>管理员登录</button></div>
    </form>
  </section>
  <div id="user-app" class="stack" hidden>
    <div class="header-row">
      <div><h2>普通用户状态与替代操作</h2><p class="muted">四维行键：来源版本 | 内容入口 | 设备族 | 播放内核。</p></div>
      <div class="header-actions">
        <a href="/admin" data-admin-link hidden>进入管理页</a>
        <button type="button" data-logout>退出</button>
      </div>
    </div>
    <section id="summary-grid" class="summary-grid" aria-label="固定分母摘要"></section>
    <section class="panel" aria-label="筛选">
      <div class="filters">
        <div class="filter-group">
          <span id="filter-source-label" class="filter-label">来源版本 / 内容入口</span>
          <div id="filter-source" class="chips" role="group" aria-labelledby="filter-source-label" data-filter-source></div>
        </div>
        <div class="filter-group">
          <span id="filter-terminal-label" class="filter-label">设备族 / 播放内核</span>
          <div id="filter-terminal" class="chips" role="group" aria-labelledby="filter-terminal-label" data-filter-terminal></div>
        </div>
      </div>
      <p id="visible-count" class="muted" role="status" aria-live="polite"></p>
    </section>
    <section id="matrix-rows" class="rows" aria-label="兼容矩阵组合"></section>
    <section id="fallback-panel" class="fallback" hidden tabindex="-1" aria-labelledby="fallback-title">
      <h2 id="fallback-title" tabindex="-1">失败替代操作</h2>
      <div id="fallback-key" class="keyline"></div>
      <p id="fallback-reason"></p>
      <ul id="fallback-actions" class="actions"></ul>
      <p id="fallback-status" class="ok-note" role="status" aria-live="polite"></p>
      <p id="fallback-support" class="support-note" hidden></p>
      <div><button type="button" data-fallback-close>关闭并返回该组合</button></div>
    </section>
  </div>
</main>
<script nonce="__NONCE__">__JS__</script>
</body></html>
"""

ADMIN_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MyTV 0.17.2 兼容矩阵 · 管理员</title><style nonce="__NONCE__">__CSS__</style></head>
<body>
<a class="skip" href="#main">跳到主要内容</a>
<main id="main" class="wrap stack" tabindex="-1">
  <div class="header-row">
    <div>
      <h1>兼容矩阵管理页</h1>
      <p class="lede">本地隔离证据查看。固定四维行键与分母，过期记录自动降级为未知；仅管理员会话可读取详情 API。</p>
    </div>
    <div class="header-actions"><button type="button" data-admin-logout>退出管理员</button></div>
  </div>
  <p id="admin-error" class="error-note" role="alert" hidden></p>
  <p id="load-warning" class="error-note" role="status" aria-live="polite" hidden></p>
  <div id="admin-content" class="stack" hidden>
    <section id="summary-grid" class="summary-grid" aria-label="固定分母摘要"></section>
    <section class="panel" aria-label="筛选">
      <div class="filters">
        <div class="filter-group">
          <span id="admin-filter-source-label" class="filter-label">来源版本 / 内容入口</span>
          <div id="admin-filter-source" class="chips" role="group" aria-labelledby="admin-filter-source-label" data-filter-source></div>
        </div>
        <div class="filter-group">
          <span id="admin-filter-terminal-label" class="filter-label">设备族 / 播放内核</span>
          <div id="admin-filter-terminal" class="chips" role="group" aria-labelledby="admin-filter-terminal-label" data-filter-terminal></div>
        </div>
      </div>
      <p id="visible-count" class="muted" role="status" aria-live="polite"></p>
    </section>
    <div class="table-wrap" tabindex="0" aria-label="兼容矩阵明细表，窄屏可纵向阅读">
      <table class="matrix-table">
        <thead><tr><th>四维行键</th><th>状态</th><th>原因</th><th>样本计数</th><th>证据时间 / 失效</th><th>管理员详情</th></tr></thead>
        <tbody id="admin-rows"></tbody>
      </table>
    </div>
  </div>
</main>
<script nonce="__NONCE__">__JS__</script>
</body></html>
"""

FORBIDDEN_HTML = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要管理员权限</title><style nonce="__NONCE__">__CSS__</style></head>
<body><main id="main" class="wrap stack"><section class="panel"><h1>需要管理员权限</h1><p>该页面不会向普通用户或匿名会话返回管理员证据详情。</p><p><a href="/">返回普通用户页并使用本地管理员口令登录</a></p></section></main></body></html>
"""


def _render_page(template: str, script: str, nonce: str) -> str:
    return (
        template.replace("__NONCE__", html.escape(nonce, quote=True))
        .replace("__CSS__", COMMON_CSS)
        .replace("__JS__", COMMON_JS + script)
    )


def _render_forbidden(nonce: str) -> str:
    return FORBIDDEN_HTML.replace("__NONCE__", html.escape(nonce, quote=True)).replace("__CSS__", COMMON_CSS)


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class MatrixApplication:
    def __init__(
        self,
        repo_root: Path,
        *,
        admin_token: str | None = None,
        now: datetime | Callable[[], datetime] | None = None,
        ttl_hours: float = 24.0,
    ) -> None:
        if ttl_hours < 0:
            raise ValueError("ttl_hours must be non-negative")
        self.repo_root = Path(repo_root)
        self.admin_token = admin_token or secrets.token_urlsafe(24)
        self.ttl = timedelta(hours=float(ttl_hours))
        if now is None:
            self._clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)
        elif callable(now):
            self._clock = now
        else:
            fixed = _utc(now)
            self._clock = lambda: fixed
        self.evidence, self.load_errors = load_matrix_evidence(self.repo_root)
        self._sessions: dict[str, dict[str, str]] = {}
        self._lock = threading.Lock()

    def now(self) -> datetime:
        return _utc(self._clock())

    def create_session(self, role: str = "anonymous") -> tuple[str, dict[str, str]]:
        sid = secrets.token_urlsafe(24)
        session = {"role": role, "csrf": secrets.token_urlsafe(18)}
        with self._lock:
            self._sessions[sid] = session
        return sid, session

    def get_session(self, sid: str | None) -> tuple[dict[str, str] | None, str | None]:
        if not sid:
            return None, None
        with self._lock:
            session = self._sessions.get(sid)
        return (session, sid) if session is not None else (None, None)

    def payload(self, view: str, *, source: str = "all", terminal: str = "all") -> dict[str, Any]:
        return build_payload(
            self.evidence,
            self.load_errors,
            view=view,
            now=self.now(),
            ttl=self.ttl,
            source=source,
            terminal=terminal,
        )


class MatrixHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], app: MatrixApplication) -> None:
        super().__init__(address, MatrixRequestHandler)
        self.app = app


class MatrixRequestHandler(BaseHTTPRequestHandler):
    server_version = "MyTVMatrixLocal/1.0"

    @property
    def app(self) -> MatrixApplication:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, _format: str, *_args: Any) -> None:  # noqa: A003
        return

    def _expected_hosts(self) -> set[str]:
        port = self.server.server_address[1]  # type: ignore[attr-defined]
        return {f"127.0.0.1:{port}", f"localhost:{port}"}

    def _expected_origins(self) -> set[str]:
        return {f"http://{host}" for host in self._expected_hosts()}

    def _host_ok(self) -> bool:
        return self.headers.get("Host", "") in self._expected_hosts()

    def _send(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        nonce: str | None = None,
        set_cookie: str | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if nonce:
            csp = (
                "default-src 'none'; "
                f"script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
                "connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
            )
            self.send_header("Content-Security-Policy", csp)
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, payload: Any, *, set_cookie: str | None = None) -> None:
        self._send(status, _json_bytes(payload), "application/json; charset=utf-8", set_cookie=set_cookie)

    def _send_html(self, status: int, document: str) -> None:
        self._send(status, document.encode("utf-8"), "text/html; charset=utf-8")

    def _cookie_sid(self) -> str | None:
        raw = self.headers.get("Cookie", "")
        if not raw:
            return None
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return None
        morsel = jar.get("mytv_matrix_session")
        return morsel.value if morsel else None

    def _cookie_value(self, sid: str) -> str:
        return f"mytv_matrix_session={sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400"

    def _session_or_new(self) -> tuple[str, dict[str, str], bool]:
        sid = self._cookie_sid()
        session, valid_sid = self.app.get_session(sid)
        if session is not None and valid_sid is not None:
            return valid_sid, session, False
        new_sid, new_session = self.app.create_session("anonymous")
        return new_sid, new_session, True

    def _same_origin_ok(self) -> bool:
        origin = self.headers.get("Origin", "")
        if origin not in self._expected_origins():
            return False
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        return content_type == "application/json"

    def _csrf_ok(self, session: dict[str, str]) -> bool:
        supplied = self.headers.get("X-Matrix-CSRF", "")
        return bool(supplied) and secrets.compare_digest(supplied, session["csrf"])

    def _parse_filters(self, query: str) -> tuple[str, str]:
        parsed = parse_qs(query, keep_blank_values=True)
        unknown = set(parsed) - {"source", "terminal"}
        if unknown:
            raise ValueError("invalid filter")
        source = parsed.get("source", ["all"])[0] or "all"
        terminal = parsed.get("terminal", ["all"])[0] or "all"
        if len(parsed.get("source", [])) > 1 or len(parsed.get("terminal", [])) > 1:
            raise ValueError("invalid filter")
        return source, terminal

    def do_GET(self) -> None:  # noqa: N802
        if not self._host_ok():
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_host"})
            return
        split = urlsplit(self.path)
        path = split.path
        sid, session, created = self._session_or_new()
        set_cookie = self._cookie_value(sid) if created else None

        if path == "/":
            nonce = secrets.token_urlsafe(12)
            document = _render_page(USER_HTML, USER_JS, nonce)
            self._send(HTTPStatus.OK, document.encode("utf-8"), "text/html; charset=utf-8", nonce=nonce, set_cookie=set_cookie)
            return
        if path == "/admin":
            if session["role"] != "admin":
                nonce = secrets.token_urlsafe(12)
                self._send(HTTPStatus.FORBIDDEN, _render_forbidden(nonce).encode("utf-8"), "text/html; charset=utf-8", nonce=nonce, set_cookie=set_cookie)
                return
            nonce = secrets.token_urlsafe(12)
            document = _render_page(ADMIN_HTML, ADMIN_JS, nonce)
            self._send(HTTPStatus.OK, document.encode("utf-8"), "text/html; charset=utf-8", nonce=nonce, set_cookie=set_cookie)
            return
        if path == "/api/session":
            self._send_json(HTTPStatus.OK, {"role": session["role"], "csrf": session["csrf"]}, set_cookie=set_cookie)
            return
        if path in ("/api/public/matrix", "/api/admin/matrix"):
            if path == "/api/admin/matrix":
                if session["role"] == "anonymous":
                    self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "authentication_required"}, set_cookie=set_cookie)
                    return
                if session["role"] != "admin":
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": "admin_required"}, set_cookie=set_cookie)
                    return
            else:
                if session["role"] not in ("user", "admin"):
                    self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "authentication_required"}, set_cookie=set_cookie)
                    return
            try:
                source, terminal = self._parse_filters(split.query)
                payload = self.app.payload("admin" if path == "/api/admin/matrix" else "public", source=source, terminal=terminal)
            except ValueError:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_filter"}, set_cookie=set_cookie)
                return
            self._send_json(HTTPStatus.OK, payload, set_cookie=set_cookie)
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"}, set_cookie=set_cookie)

    def do_POST(self) -> None:  # noqa: N802
        if not self._host_ok() or not self._same_origin_ok():
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "origin_denied"})
            return
        split = urlsplit(self.path)
        path = split.path
        if path not in ("/api/session", "/api/session/logout"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return
        sid = self._cookie_sid()
        session, _valid_sid = self.app.get_session(sid)
        if session is None or not self._csrf_ok(session):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "csrf_failed"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > 4096:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_body"})
            return
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_json"})
            return
        if not isinstance(body, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_body"})
            return
        if path == "/api/session/logout":
            new_sid, new_session = self.app.create_session("anonymous")
            self._send_json(HTTPStatus.OK, {"role": "anonymous", "csrf": new_session["csrf"]}, set_cookie=self._cookie_value(new_sid))
            return
        role = body.get("role")
        if role == "user":
            new_sid, new_session = self.app.create_session("user")
        elif role == "admin":
            token = body.get("token")
            if not isinstance(token, str) or not secrets.compare_digest(token, self.app.admin_token):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "admin_denied"})
                return
            new_sid, new_session = self.app.create_session("admin")
        else:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_role"})
            return
        self._send_json(HTTPStatus.OK, {"role": new_session["role"], "csrf": new_session["csrf"]}, set_cookie=self._cookie_value(new_sid))

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send_json(HTTPStatus.METHOD_NOT_ALLOWED, {"error": "method_not_allowed"})


class MatrixServer:
    def __init__(
        self,
        repo_root: Path,
        *,
        admin_token: str | None = None,
        port: int = 0,
        now: datetime | Callable[[], datetime] | None = None,
        ttl_hours: float = 24.0,
    ) -> None:
        self.app = MatrixApplication(repo_root, admin_token=admin_token, now=now, ttl_hours=ttl_hours)
        self.httpd = MatrixHTTPServer(("127.0.0.1", int(port)), self.app)
        self.port = int(self.httpd.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread: threading.Thread | None = None

    def start_in_thread(self) -> "MatrixServer":
        self._thread = threading.Thread(target=self.httpd.serve_forever, name="matrix-loopback", daemon=True)
        self._thread.start()
        return self

    def serve_forever(self) -> None:
        self.httpd.serve_forever()

    def stop(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def __enter__(self) -> "MatrixServer":
        self.start_in_thread()
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.stop()
