#!/usr/bin/env python3
"""Isolated 0.17.2 D2 direct-pilot endurance QA harness.

Uses only loopback HTTPS synthetic media, a real headless Chrome/Chromium process, and
the local direct-pilot Node control plane. The test intentionally waits through
the production 60-second renewal point, cross-channel lease replacement,
browser-context offline failure, explicit manual replay, and final stop/release
verification. It never contacts real providers or changes production assets.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:
    from . import channel_qa, media as media_mod, qa as qa_mod
except ImportError:
    import channel_qa  # type: ignore
    import media as media_mod  # type: ignore
    import qa as qa_mod  # type: ignore

ENDURANCE_DEPS = tuple(dict.fromkeys((*channel_qa.CHANNEL_DEPS, *(
    "scripts/direct-pilot/server-entry.ts",
    "scripts/direct-pilot/leases.sql",
    "migrations/0001_init.sql",
))))
NODE_ENV = {
    "MYTV_PILOT_CHANNELS": "live,vod,music,radio",
    "MYTV_PILOT_MAX_CONCURRENT": "2",
}
ENABLED = list(channel_qa.ENABLED)
PLAN_PATH = "/api/v2/playback/plans"
RENEW_PATH = "/api/v2/playback/leases/renew"
STOP_PATH = "/api/v2/playback/leases/stop"

EXPECTED_SCENARIOS = (
    "mount",
    "long-play-real-renewal",
    "channel-switch-generation",
    "offline-fail-closed-manual-recovery",
    "stop-lease-verification",
    "isolation-and-zero-egress",
)
HISTORY_NOTES = (
    {
        "stage": "首次启动",
        "symptom": "本机回环监听报 PermissionError: [Errno 1] Operation not permitted",
        "cause": "执行沙箱阻止绑定 127.0.0.1 临时端口，尚未进入应用验证",
        "resolution": "按环境规则升级运行；脚本仍只使用回环隔离服务与合成媒体",
    },
    {
        "stage": "第二轮脚本检查",
        "symptom": "NameError: name 'Boolean' is not defined",
        "cause": "Python 辅助函数误写了 JavaScript 风格 Boolean()",
        "resolution": "改为 Python bool()；未记为产品失败",
    },
    {
        "stage": "第三轮完整流程",
        "symptom": "43/45 通过；stop 后 currentSrc 断言失败；Node 出站统计检查失败",
        "cause": "stop 后浏览器会保留上一 currentSrc（但播放已暂停/失活且无流量）；脚本误读了 counts_delta 中不存在的 attempts 字段",
        "resolution": "停租断言改为暂停/失活/静默，currentSrc 残留保留为诊断缺口；Node 计数校验改为核对初末快照与 after/delta，并要求初末均已知且 attempts 为 0",
    },
    {
        "stage": "离线续租失败观测",
        "symptom": "续租失败后播放暂停且无新媒体请求，但页面快照仍保留上一 currentSrc 且 errorCode 为空",
        "cause": "已结算的播放 Promise 不会把后续定时续租失败重新暴露给当前页面快照",
        "resolution": "不将 currentSrc 残留误判为持续播放；记为失败诊断状态缺口，手动重播单独验证",
    },
    {
        "stage": "第四轮完整流程",
        "symptom": "44/45 通过；停租检查读取顶层 active 失败，其余停租/续租拒绝/幂等与隔离检查均通过",
        "cause": "channel_qa._snap() 不导出顶层 active 字段；数秒定向复现确认 stop 后实际为 status=idle、paused=true、readyState=0、无新媒体请求",
        "resolution": "停租断言改为校验实际导出的 status=idle、paused=true、readyState=0 与静默网络；用同一实跑报告和定向复现修正，避免无故重复长跑",
    },
    {
        "stage": "最终轮复核增强",
        "symptom": "停租检查曾用 int(readyState or 0)，字段缺失会被折成 0",
        "cause": "宽松类型转换没有区分缺失字段、None、字符串或布尔值",
        "resolution": "改为严格要求字段存在且 type(value) is int、value == 0；另用缺失/None/字符串/布尔/非零值负例单独校验",
    },
)

JS_OBSERVE = r"""() => {
  const original = globalThis.fetch.bind(globalThis);
  window.__enduranceOriginalFetch = original;
  const events = [];
  const labels = new Map();
  const rawLeases = new Map();
  let nextLabel = 0;
  const labelFor = (id) => {
    if (typeof id !== 'string' || !id) return null;
    if (!labels.has(id)) {
      nextLabel += 1;
      const label = `L${nextLabel}`;
      labels.set(id, label);
      rawLeases.set(label, id);
    }
    return labels.get(id);
  };
  const leaseOf = (value) => {
    if (!value || typeof value !== 'object') return null;
    return {
      lease: labelFor(value.id),
      generation: Number.isSafeInteger(value.generation) ? value.generation : null,
      renewAfter: Number.isSafeInteger(value.renewAfter) ? value.renewAfter : null,
      expiresAt: Number.isSafeInteger(value.expiresAt) ? value.expiresAt : null,
    };
  };
  const requestSummary = (path, body) => {
    if (path === '/api/v2/playback/plans') {
      return {
        itemId: body?.media?.itemId ?? null,
        replaces: body?.replaces ? {
          lease: labelFor(body.replaces.id),
          generation: Number.isSafeInteger(body.replaces.generation) ? body.replaces.generation : null,
        } : null,
      };
    }
    return {
      lease: labelFor(body?.lease?.id),
      generation: Number.isSafeInteger(body?.lease?.generation) ? body.lease.generation : null,
    };
  };
  const responseSummary = (path, body) => {
    if (!body || typeof body !== 'object') return null;
    if (body.error) return { errorCode: typeof body.error.code === 'string' ? body.error.code : null };
    if (path === '/api/v2/playback/plans') {
      return {
        kind: typeof body.kind === 'string' ? body.kind : null,
        issuedAt: Number.isSafeInteger(body.issuedAt) ? body.issuedAt : null,
        lease: leaseOf(body.lease),
      };
    }
    if (path === '/api/v2/playback/leases/renew') return { lease: leaseOf(body.lease) };
    return { ok: body.ok === true };
  };
  globalThis.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
    let path = '';
    try {
      const parsed = new URL(raw, location.href);
      if (parsed.origin === location.origin && [
        '/api/v2/playback/plans',
        '/api/v2/playback/leases/renew',
        '/api/v2/playback/leases/stop',
      ].includes(parsed.pathname)) path = parsed.pathname;
    } catch {}
    if (!path) return original(input, init);
    let body = null;
    try { body = init && init.body ? JSON.parse(String(init.body)) : null; } catch {}
    const startedAt = Date.now();
    let response = null;
    try {
      response = await original(input, init);
    } catch (error) {
      events.push({
        path,
        startedAt,
        endedAt: Date.now(),
        status: null,
        ok: false,
        error: Number.isFinite(Number(response?.status)) ? `http_${response.status}` : (String(error?.name || 'FetchError')),
        request: requestSummary(path, body),
        response: null,
      });
      throw error;
    }
    let parsedBody = null;
    try { parsedBody = await response.clone().json(); } catch {}
    events.push({
      path,
      startedAt,
      endedAt: Date.now(),
      status: response.status,
      ok: Boolean(response.ok),
      error: parsedBody?.error?.code ?? null,
      request: requestSummary(path, body),
      response: responseSummary(path, parsedBody),
    });
    return response;
  };
  window.__enduranceNetEvents = events;
  window.__enduranceLeaseControl = async ({path, lease, generation}) => {
    const id = rawLeases.get(lease);
    if (!id) return {status: null, ok: false, errorCode: 'unknown_lease_label', bodyOk: false};
    const response = await original(path, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': window.__PILOT__.csrf,
      },
      body: JSON.stringify({version: 2, lease: {id, generation}}),
    });
    let parsed = null;
    try { parsed = await response.json(); } catch {}
    return {
      status: response.status,
      ok: response.ok,
      errorCode: typeof parsed?.error?.code === 'string' ? parsed.error.code : null,
      bodyOk: parsed?.ok === true,
    };
  };
  window.__enduranceMediaLoads = 0;
  const originalLoad = HTMLMediaElement.prototype.load;
  HTMLMediaElement.prototype.load = function () {
    window.__enduranceMediaLoads += 1;
    return originalLoad.apply(this, arguments);
  };
  return { installed: true };
}"""

def _say(message: str) -> None:
    sys.stderr.write(f"[endurance] {message}\n")
    sys.stderr.flush()


def _wait_required(root: Path, seconds: float) -> tuple[bool, list[str]]:
    def missing() -> list[str]:
        return [
            path
            for path in ENDURANCE_DEPS
            if not (root / path).is_file() or (root / path).stat().st_size == 0
        ]

    miss = missing()
    deadline = time.monotonic() + max(0.0, seconds)
    while miss and time.monotonic() < deadline:
        time.sleep(0.5)
        miss = missing()
    return not miss, miss


def _start_backend(root: Path, origin: str, timeout: float) -> qa_mod.NodeBackend:
    backend = qa_mod.NodeBackend(root, origin)
    saved = {key: os.environ.get(key) for key in NODE_ENV}
    os.environ.update(NODE_ENV)
    try:
        backend.start(timeout=timeout)
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
    return backend


def _certificate_spki_sha256(cert_path: Path) -> str:
    openssl = shutil.which("openssl")
    if not openssl:
        raise RuntimeError("openssl_not_found")
    public_pem = subprocess.run(
        [openssl, "x509", "-in", str(cert_path), "-pubkey", "-noout"],
        capture_output=True,
        check=True,
    ).stdout
    public_der = subprocess.run(
        [openssl, "pkey", "-pubin", "-inform", "PEM", "-outform", "DER"],
        input=public_pem,
        capture_output=True,
        check=True,
    ).stdout
    return base64.b64encode(hashlib.sha256(public_der).digest()).decode("ascii")


def _launch_pinned_browser(playwright: Any, spki_hash: str) -> tuple[Any, dict[str, Any]]:
    executable, source = qa_mod._browser_executable()
    args = [
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-domain-reliability",
        "--disable-client-side-phishing-detection",
        "--disable-sync",
        "--metrics-recording-only",
        "--no-first-run",
        "--no-proxy-server",
        f"--ignore-certificate-errors-spki-list={spki_hash}",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ]
    attempts: list[dict[str, str]] = []
    if executable:
        attempts.append({"executable_path": executable, "source": source})
        attempts.append({"channel": "chrome", "source": "chrome-channel"})
    else:
        attempts.append({"channel": "chrome", "source": "chrome-channel"})
    attempts.append({"source": "playwright-bundled"})
    failures: list[str] = []
    for attempt in attempts:
        options: dict[str, Any] = {"headless": True, "args": args}
        if attempt.get("executable_path"):
            options["executable_path"] = attempt["executable_path"]
        if attempt.get("channel"):
            options["channel"] = attempt["channel"]
        try:
            browser = playwright.chromium.launch(**options)
            source_name = str(attempt.get("source") or "unknown")
            if source_name in {"system-chrome", "chrome-channel"}:
                browser_name = "Chrome"
            elif source_name == "playwright-bundled":
                browser_name = "Chromium (Playwright bundled)"
            else:
                browser_name = "Chromium-compatible"
            return browser, {
                "name": browser_name,
                "source": source_name,
                "version": browser.version,
                "headless": True,
                "certificate_mode": "loopback_spki_pin",
                "host_resolver": "loopback_only",
            }
        except Exception as error:
            failures.append(f"{attempt.get('source')}:{type(error).__name__}")
    raise RuntimeError("browser_launch_failed:" + ",".join(failures))


def _install_network_guard(context: Any, cluster: media_mod.PilotCluster) -> dict[str, int]:
    allowed = {cluster.site_origin, cluster.media_origin}
    state = {"aborted": 0, "allowed": 0}

    def guard(route: Any) -> None:
        raw = str(route.request.url)
        parsed = urllib.parse.urlsplit(raw)
        origin = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
        if parsed.scheme in {"http", "https"} and origin not in allowed:
            state["aborted"] += 1
            route.abort()
            return
        state["allowed"] += 1
        route.continue_()

    context.route("**/*", guard)
    return state


def _net_events(page: Any) -> list[dict[str, Any]]:
    try:
        value = page.evaluate("() => JSON.parse(JSON.stringify(window.__enduranceNetEvents || []))")
        return value if isinstance(value, list) else []
    except Exception:
        return []


def _snap_raw(page: Any) -> dict[str, Any]:
    value = channel_qa._snap(page)
    return value if isinstance(value, dict) else {}


def _main(page: Any) -> dict[str, Any]:
    value = _snap_raw(page).get("main")
    return value if isinstance(value, dict) else {}


def _media_request_count(cluster: media_mod.PilotCluster) -> int:
    return len(cluster.ledger_snapshot("media"))


def _direct_lease_control(
    page: Any,
    path: str,
    lease: str,
    generation: int,
) -> dict[str, Any]:
    try:
        value = page.evaluate(
            "(probe) => window.__enduranceLeaseControl(probe)",
            {"path": path, "lease": lease, "generation": generation},
        )
        return value if isinstance(value, dict) else {
            "status": None,
            "ok": False,
            "errorCode": "invalid_probe_result",
            "bodyOk": False,
        }
    except Exception as error:
        return {
            "status": None,
            "ok": False,
            "errorCode": type(error).__name__,
            "bodyOk": False,
        }


def _find_last_plan(events: list[dict[str, Any]], item_id: str) -> dict[str, Any] | None:
    for event in reversed(events):
        if event.get("path") == PLAN_PATH and (event.get("request") or {}).get("itemId") == item_id:
            return event
    return None


def _exact_zero_int(fields: dict[str, Any], key: str) -> bool:
    """Return True only when key exists and is an integer zero."""
    return key in fields and type(fields.get(key)) is int and fields.get(key) == 0


def _sample_playback(page: Any) -> dict[str, Any]:
    snap = _snap_raw(page)
    main = snap.get("main") if isinstance(snap.get("main"), dict) else {}
    return {
        "at": int(time.time() * 1000),
        "currentTime": channel_qa._ct(snap),
        "paused": bool(main.get("paused")),
        "readyState": int(main.get("readyState") or 0),
        "srcPath": str(main.get("srcPath") or ""),
        "error": main.get("error"),
        "itemId": snap.get("itemId"),
        "status": snap.get("status"),
        "errorCode": snap.get("errorCode"),
    }


def _run_scenarios(
    page: Any,
    context: Any,
    cluster: media_mod.PilotCluster,
    backend: qa_mod.NodeBackend,
    tracker: qa_mod.BrowserTracker,
    report: dict[str, Any],
    args: argparse.Namespace,
    sanitize: Any,
) -> None:
    scenarios = report["scenarios"]
    evidence = report["evidence"]
    gaps = report["gaps"]

    mount_checks: list[dict[str, Any]] = []
    mount = channel_qa._mount(page, ENABLED, fresh=False)
    qa_mod._check(
        mount_checks,
        "channel-pilot-mounted",
        mount.get("ok") is True and mount.get("enabledChannels") == ENABLED,
        {"enabled": mount.get("enabledChannels"), "error": sanitize(mount.get("error"))},
    )
    channel_qa._scenario(scenarios, "mount", mount_checks)

    # 1. Real-time long playback through the production 60-second renewal point.
    _say("loading live-1 and waiting for the real 60s renewal")
    checks: list[dict[str, Any]] = []
    renewal_marks = channel_qa._marks(cluster)
    play_started_ms = int(time.time() * 1000)
    initial = channel_qa._call(page, "play", ["live-1"], 17_000)
    initial_snap = initial.get("snapshot") or {}
    initial_main = initial_snap.get("main") or {}
    qa_mod._check(
        checks,
        "live-1-play-resolves",
        bool(initial.get("ok"))
        and initial_snap.get("itemId") == "live-1"
        and initial_main.get("paused") is False
        and initial_main.get("error") is None,
        {"itemId": initial_snap.get("itemId"), "error": sanitize((initial.get("error") or {}).get("code"))},
    )
    _, initial_progress, initial_delta = channel_qa._progress(page, "main", 0.18, 6.0)
    qa_mod._check(
        checks,
        "live-1-initial-progress",
        initial_delta >= 0.15 and not (initial_progress.get("main") or {}).get("paused"),
        {"delta": round(initial_delta, 3)},
    )

    events = _net_events(page)
    initial_plan = _find_last_plan(events, "live-1")
    initial_lease = ((initial_plan or {}).get("response") or {}).get("lease") or {}
    qa_mod._check(
        checks,
        "initial-plan-lease",
        bool(initial_plan)
        and initial_plan.get("status") == 200
        and initial_lease.get("lease") == "L1"
        and initial_lease.get("generation") == 1
        and isinstance(initial_lease.get("renewAfter"), int)
        and isinstance(initial_lease.get("expiresAt"), int)
        and initial_lease["renewAfter"] > play_started_ms + 55_000
        and initial_lease["expiresAt"] > initial_lease["renewAfter"],
        {"lease": initial_lease.get("lease"), "generation": initial_lease.get("generation")},
    )
    page.evaluate("() => { window.__enduranceMediaLoads = 0; }")

    samples: list[dict[str, Any]] = []
    renew_event: dict[str, Any] | None = None
    renewal_deadline = time.monotonic() + max(66.0, float(args.renew_timeout))
    while time.monotonic() < renewal_deadline:
        samples.append(_sample_playback(page))
        current_events = _net_events(page)
        for event in current_events:
            request = event.get("request") or {}
            if (
                event.get("path") == RENEW_PATH
                and request.get("lease") == initial_lease.get("lease")
                and request.get("generation") == initial_lease.get("generation")
                and event.get("status") == 200
            ):
                renew_event = event
                break
        if renew_event is not None:
            break
        time.sleep(1.0)

    qa_mod._check(
        checks,
        "renewal-observed-after-real-60s",
        renew_event is not None,
        {"observed": renew_event is not None, "samples": len(samples)},
    )
    if renew_event is not None:
        renewed_lease = ((renew_event.get("response") or {}).get("lease") or {})
        renew_delay_ms = int(renew_event.get("startedAt") or 0) - int(initial_lease.get("renewAfter") or 0)
        renew_elapsed_ms = int(renew_event.get("startedAt") or 0) - play_started_ms
        qa_mod._check(
            checks,
            "renewal-request-same-lease-generation",
            (renew_event.get("request") or {}).get("lease") == initial_lease.get("lease")
            and (renew_event.get("request") or {}).get("generation") == initial_lease.get("generation")
            and renewed_lease.get("lease") == initial_lease.get("lease")
            and renewed_lease.get("generation") == initial_lease.get("generation"),
            {"lease": renewed_lease.get("lease"), "generation": renewed_lease.get("generation")},
        )
        qa_mod._check(
            checks,
            "renewal-timing-matches-lease-clock",
            renew_elapsed_ms >= 55_000
            and -1_000 <= renew_delay_ms <= 4_000
            and renewed_lease.get("renewAfter", 0) > initial_lease.get("renewAfter", 0)
            and renewed_lease.get("expiresAt", 0) > initial_lease.get("expiresAt", 0),
            {"elapsed_ms": renew_elapsed_ms, "delay_after_renewAfter_ms": renew_delay_ms},
        )
    else:
        renewed_lease = {}
        renew_elapsed_ms = None
        renew_delay_ms = None

    _, post_renew_before, _ = channel_qa._progress(page, "main", 0.2, 6.0)
    time.sleep(1.2)
    post_renew_after = _snap_raw(page)
    post_renew_delta = channel_qa._ct(post_renew_after) - channel_qa._ct(post_renew_before)
    healthy_samples = [
        sample
        for sample in samples
        if sample.get("paused") is False
        and sample.get("error") is None
        and sample.get("errorCode") is None
        and sample.get("itemId") == "live-1"
        and int(sample.get("readyState") or 0) >= 2
    ]
    positions = [float(sample.get("currentTime") or 0.0) for sample in samples]
    continuous_progress = max(positions) - min(positions) if positions else 0.0
    qa_mod._check(
        checks,
        "long-play-continuous-across-renewal",
        len(samples) >= 20
        and len(healthy_samples) == len(samples)
        and continuous_progress >= 15.0
        and post_renew_delta >= 0.75
        and not (post_renew_after.get("main") or {}).get("paused"),
        {
            "samples": len(samples),
            "healthy_samples": len(healthy_samples),
            "continuous_progress_s": round(continuous_progress, 3),
            "post_renew_delta_s": round(post_renew_delta, 3),
        },
    )
    media_loads_during = page.evaluate("() => Number(window.__enduranceMediaLoads || 0)")
    qa_mod._check(
        checks,
        "renewal-does-not-reload-media",
        media_loads_during == 0 and post_renew_after.get("itemId") == "live-1",
        {"media_loads": media_loads_during, "itemId": post_renew_after.get("itemId")},
    )
    renewal_events = channel_qa._delta(cluster, renewal_marks)
    renewal_routes = channel_qa._routes(renewal_events["media"])
    qa_mod._check(
        checks,
        "renewal-direct-live-routes",
        int(renewal_routes.get("media_live", 0)) >= 1
        and (int(renewal_routes.get("media_live_variant", 0)) >= 1 or int(renewal_routes.get("media_segment", 0)) >= 1),
        {"routes": renewal_routes},
    )
    evidence.append(
        "长播续租：`live-1` 真实播放跨过 60 秒续租点；"
        f"续租请求距首次播放 {renew_elapsed_ms if renew_elapsed_ms is not None else 'n/a'} ms，"
        f"相对 `renewAfter` 偏差 {renew_delay_ms if renew_delay_ms is not None else 'n/a'} ms，"
        f"连续采样 {len(healthy_samples)}/{len(samples)} 健康，进度跨度 {continuous_progress:.2f}s，续租后无媒体重载"
    )
    channel_qa._scenario(
        scenarios,
        "long-play-real-renewal",
        checks,
        {
            "samples": len(samples),
            "renew_elapsed_ms": renew_elapsed_ms,
            "renew_delay_after_renewAfter_ms": renew_delay_ms,
            "continuous_progress_s": round(continuous_progress, 3),
        },
    )

    # 2. Cross-channel switch is an atomic replacement that advances generation.
    _say("switching live-1 -> vod-1 -> live-2 and checking lease generations")
    checks = []
    switch_events_before = len(_net_events(page))
    switch_result = channel_qa._call(page, "play", ["vod-1"], 18_000)
    switch_snap = switch_result.get("snapshot") or {}
    qa_mod._check(
        checks,
        "vod-1-switch-resolves",
        bool(switch_result.get("ok"))
        and switch_snap.get("itemId") == "vod-1"
        and not (switch_snap.get("main") or {}).get("paused")
        and not (switch_snap.get("main") or {}).get("error"),
        {"itemId": switch_snap.get("itemId"), "error": sanitize((switch_result.get("error") or {}).get("code"))},
    )
    _, vod_progress, vod_delta = channel_qa._progress(page, "main", 0.18, 6.0)
    qa_mod._check(
        checks,
        "vod-1-real-progress-after-switch",
        vod_delta >= 0.15 and not (vod_progress.get("main") or {}).get("paused"),
        {"delta": round(vod_delta, 3)},
    )
    events_after_vod = _net_events(page)
    new_events = events_after_vod[switch_events_before:]
    vod_plan = _find_last_plan(events_after_vod, "vod-1")
    vod_request = (vod_plan or {}).get("request") or {}
    vod_lease = ((vod_plan or {}).get("response") or {}).get("lease") or {}
    qa_mod._check(
        checks,
        "vod-switch-replaces-same-lease-generation",
        bool(vod_plan)
        and vod_plan.get("status") == 200
        and (vod_request.get("replaces") or {}).get("lease") == initial_lease.get("lease")
        and (vod_request.get("replaces") or {}).get("generation") == 1
        and vod_lease.get("lease") == initial_lease.get("lease")
        and vod_lease.get("generation") == 2,
        {"generation": vod_lease.get("generation"), "lease": vod_lease.get("lease")},
    )
    early_stops = [
        event
        for event in new_events
        if event.get("path") == STOP_PATH
        and (event.get("request") or {}).get("lease") == initial_lease.get("lease")
        and (event.get("request") or {}).get("generation") == 1
        and int(event.get("startedAt") or 0) < int((vod_plan or {}).get("startedAt") or 0)
    ]
    qa_mod._check(checks, "switch-does-not-stop-old-generation-first", len(early_stops) == 0, {"early_stops": len(early_stops)})
    stale_renew = _direct_lease_control(page, RENEW_PATH, "L1", 1)
    qa_mod._check(
        checks,
        "stale-generation-renew-rejected",
        stale_renew.get("status") == 409
        and stale_renew.get("errorCode") == "lease_conflict",
        {"status": stale_renew.get("status"), "errorCode": stale_renew.get("errorCode")},
    )

    live_switch = channel_qa._call(page, "play", ["live-2"], 18_000)
    live_snap = live_switch.get("snapshot") or {}
    qa_mod._check(
        checks,
        "live-2-switch-resolves",
        bool(live_switch.get("ok"))
        and live_snap.get("itemId") == "live-2"
        and not (live_snap.get("main") or {}).get("paused")
        and not (live_snap.get("main") or {}).get("error"),
        {"itemId": live_snap.get("itemId"), "error": sanitize((live_switch.get("error") or {}).get("code"))},
    )
    _, live2_progress, live2_delta = channel_qa._progress(page, "main", 0.16, 6.0)
    qa_mod._check(
        checks,
        "live-2-real-progress-before-offline",
        live2_delta >= 0.13 and not (live2_progress.get("main") or {}).get("paused"),
        {"delta": round(live2_delta, 3)},
    )
    events_after_live = _net_events(page)
    live2_plan = _find_last_plan(events_after_live, "live-2")
    live2_request = (live2_plan or {}).get("request") or {}
    live2_lease = ((live2_plan or {}).get("response") or {}).get("lease") or {}
    qa_mod._check(
        checks,
        "live-2-replaces-vod-generation",
        bool(live2_plan)
        and live2_plan.get("status") == 200
        and (live2_request.get("replaces") or {}).get("lease") == vod_lease.get("lease")
        and (live2_request.get("replaces") or {}).get("generation") == 2
        and live2_lease.get("lease") == vod_lease.get("lease")
        and live2_lease.get("generation") == 3,
        {"generation": live2_lease.get("generation"), "lease": live2_lease.get("lease")},
    )
    evidence.append(
        "切台换代：`live-1`（代次 1，续租后仍为 1）→ `vod-1`（同 ID 代次 2）→ `live-2`（同 ID 代次 3），"
        f"切台进度分别 +{vod_delta:.2f}s / +{live2_delta:.2f}s，旧代次未被先行 stop"
    )
    channel_qa._scenario(
        scenarios,
        "channel-switch-generation",
        checks,
        {"vod_generation": vod_lease.get("generation"), "live2_generation": live2_lease.get("generation")},
    )

    # 3. Offline until renewal fails, then online: prove no automatic replay,
    # then explicitly replay manually and verify it succeeds.
    _say("offline fail-closed test: waiting for the active lease renewal failure")
    checks = []
    offline_start_ms = int(time.time() * 1000)
    context.set_offline(True)
    time.sleep(0.5)
    offline_js = page.evaluate("() => ({online: navigator.onLine})")
    qa_mod._check(checks, "browser-context-is-offline", offline_js.get("online") is False, {"online": offline_js.get("online")})

    offline_renew_failure: dict[str, Any] | None = None
    offline_samples: list[dict[str, Any]] = []
    offline_deadline = time.monotonic() + max(66.0, float(args.renew_timeout))
    while time.monotonic() < offline_deadline:
        offline_samples.append(_sample_playback(page))
        for event in _net_events(page):
            request = event.get("request") or {}
            if (
                event.get("path") == RENEW_PATH
                and event.get("startedAt", 0) >= offline_start_ms
                and request.get("lease") == live2_lease.get("lease")
                and request.get("generation") == live2_lease.get("generation")
                and event.get("status") is None
                and event.get("ok") is False
            ):
                offline_renew_failure = event
                break
        final_offline_snap = _snap_raw(page)
        offline_main = final_offline_snap.get("main") or {}
        if offline_renew_failure is not None and offline_main.get("paused") is True:
            break
        time.sleep(1.0)

    offline_duration_ms = int(time.time() * 1000) - offline_start_ms
    final_offline_snap = _snap_raw(page)
    offline_main = final_offline_snap.get("main") or {}
    qa_mod._check(
        checks,
        "offline-renew-attempt-fails-at-lease-timer",
        offline_renew_failure is not None
        and int(offline_renew_failure.get("startedAt") or 0) >= int(live2_lease.get("renewAfter") or 0) - 1_000,
        {
            "observed": offline_renew_failure is not None,
            "offline_elapsed_ms": offline_duration_ms,
        },
    )
    offline_media_after_failure = _media_request_count(cluster)
    time.sleep(0.8)
    offline_quiet_delta = _media_request_count(cluster) - offline_media_after_failure
    qa_mod._check(
        checks,
        "offline-player-pauses-and-quiesces",
        offline_main.get("paused") is True and offline_quiet_delta == 0,
        {
            "paused": offline_main.get("paused"),
            "new_media_requests": offline_quiet_delta,
        },
    )
    diagnostic_gap = (
        "离线续租失败后播放器已暂停且无新媒体请求，但页面快照仍保留上一媒体 currentSrc 且 errorCode 为空；"
        "这属于失败诊断状态未充分暴露，需要后续产品/播放器层确认是否补齐。"
    )
    if offline_main.get("srcPath") and final_offline_snap.get("errorCode") is None:
        if diagnostic_gap not in gaps:
            gaps.append(diagnostic_gap)

    events_before_online = len(_net_events(page))
    media_before_online = _media_request_count(cluster)
    context.set_offline(False)
    time.sleep(0.5)
    online_js = page.evaluate("() => ({online: navigator.onLine})")
    qa_mod._check(checks, "browser-context-back-online", online_js.get("online") is True, {"online": online_js.get("online")})
    _say("online restored: checking no automatic recovery before manual replay")
    time.sleep(3.0)
    events_after_online = _net_events(page)
    media_after_online = _media_request_count(cluster)
    online_auto_events = [
        event
        for event in events_after_online[events_before_online:]
        if event.get("path") in {PLAN_PATH, RENEW_PATH, STOP_PATH}
    ]
    snap_after_online = _snap_raw(page)
    online_main = snap_after_online.get("main") or {}
    qa_mod._check(
        checks,
        "online-restore-no-automatic-replay",
        len(online_auto_events) == 0
        and media_after_online == media_before_online
        and online_main.get("paused") is True,
        {
            "auto_control_requests": len(online_auto_events),
            "new_media_requests": media_after_online - media_before_online,
            "paused": online_main.get("paused"),
        },
    )

    manual_events_before = len(_net_events(page))
    _say("manual replay after online restore")
    manual_replay = channel_qa._call(page, "play", ["live-1"], 17_000)
    manual_snap = manual_replay.get("snapshot") or {}
    qa_mod._check(
        checks,
        "manual-replay-after-offline-succeeds",
        bool(manual_replay.get("ok"))
        and manual_snap.get("itemId") == "live-1"
        and not (manual_snap.get("main") or {}).get("paused")
        and not (manual_snap.get("main") or {}).get("error"),
        {"itemId": manual_snap.get("itemId"), "error": sanitize((manual_replay.get("error") or {}).get("code"))},
    )
    _, manual_progress, manual_delta = channel_qa._progress(page, "main", 0.16, 6.0)
    qa_mod._check(
        checks,
        "manual-replay-real-progress",
        manual_delta >= 0.13 and not (manual_progress.get("main") or {}).get("paused"),
        {"delta": round(manual_delta, 3)},
    )
    events_after_manual = _net_events(page)
    manual_plan = _find_last_plan(events_after_manual[manual_events_before:], "live-1")
    manual_lease = ((manual_plan or {}).get("response") or {}).get("lease") or {}
    qa_mod._check(
        checks,
        "manual-replay-issues-fresh-plan",
        bool(manual_plan)
        and manual_plan.get("status") == 200
        and (manual_plan.get("request") or {}).get("replaces") is None
        and manual_lease.get("generation") == 1
        and manual_lease.get("lease") != live2_lease.get("lease"),
        {"lease": manual_lease.get("lease"), "generation": manual_lease.get("generation")},
    )
    evidence.append(
        "断网与恢复：浏览器离线 {:.1f}s 后到达真实续租点，续租失败并使播放暂停；恢复联网 3s 内自动控制请求/媒体请求均为 0（无自动恢复）；显式手动重播 `live-1` 成功并继续 +{:.2f}s".format(
            offline_duration_ms / 1000.0,
            manual_delta,
        )
    )
    channel_qa._scenario(
        scenarios,
        "offline-fail-closed-manual-recovery",
        checks,
        {
            "offline_duration_ms": offline_duration_ms,
            "manual_lease_generation": manual_lease.get("generation"),
        },
    )

    # 4. Stop the active lease, prove no new media, reject renewal, and check
    # idempotent repeated stop.
    _say("stopping active lease and verifying release semantics")
    checks = []
    events_before_stop = len(_net_events(page))
    stop_result = channel_qa._call(page, "stop", [], 8_000)
    stop_snap = stop_result.get("snapshot") or {}
    stop_main = stop_snap.get("main") or {}
    qa_mod._check(
        checks,
        "stop-resolves-and-idles-playback",
        bool(stop_result.get("ok"))
        and stop_main.get("paused") is True
        and stop_snap.get("status") == "idle"
        and _exact_zero_int(stop_main, "readyState"),
        {
            "paused": stop_main.get("paused"),
            "status": stop_snap.get("status"),
            "readyState_present": "readyState" in stop_main,
            "readyState": stop_main.get("readyState"),
        },
    )
    if stop_main.get("srcPath"):
        stop_diagnostic_gap = (
            "显式 stop 后播放已暂停并失活、无新媒体请求，但页面快照仍可能保留上一媒体 currentSrc；"
            "快照的 hasSource/srcPath 字段不能单独作为资源是否已清除的依据。"
        )
        if stop_diagnostic_gap not in gaps:
            gaps.append(stop_diagnostic_gap)
    events_after_stop = _net_events(page)
    stop_event = None
    for event in reversed(events_after_stop):
        request = event.get("request") or {}
        if (
            event.get("path") == STOP_PATH
            and request.get("lease") == manual_lease.get("lease")
            and request.get("generation") == manual_lease.get("generation")
            and event.get("status") == 200
        ):
            stop_event = event
            break
    qa_mod._check(
        checks,
        "stop-control-request-succeeds",
        stop_event is not None and ((stop_event.get("response") or {}).get("ok") is True),
        {"observed": stop_event is not None},
    )
    quiet_after_stop = channel_qa._quiet(cluster, settle=0.7, window=1.2)
    qa_mod._check(checks, "stop-quiescent-media", quiet_after_stop == 0, {"new_media_requests": quiet_after_stop})
    events_after_quiet = _net_events(page)
    trailing_control = [
        event
        for event in events_after_quiet[events_before_stop:]
        if event.get("path") in {PLAN_PATH, RENEW_PATH}
    ]
    qa_mod._check(
        checks,
        "stop-stops-renew-timers",
        len(trailing_control) == 0,
        {"trailing_plan_or_renew": len(trailing_control)},
    )
    stopped_lease_label = str(manual_lease.get("lease") or "")
    stopped_generation = int(manual_lease.get("generation") or 0)
    post_stop_renew = _direct_lease_control(
        page,
        RENEW_PATH,
        stopped_lease_label,
        stopped_generation,
    )
    duplicate_stop = _direct_lease_control(
        page,
        STOP_PATH,
        stopped_lease_label,
        stopped_generation,
    )
    qa_mod._check(
        checks,
        "post-stop-renew-rejected",
        post_stop_renew.get("ok") is False
        and post_stop_renew.get("status") == 403
        and post_stop_renew.get("errorCode") == "lease_invalid",
        {
            "status": post_stop_renew.get("status"),
            "errorCode": post_stop_renew.get("errorCode"),
        },
    )
    qa_mod._check(
        checks,
        "duplicate-stop-idempotent",
        duplicate_stop.get("status") == 200 and duplicate_stop.get("bodyOk") is True,
        {"status": duplicate_stop.get("status"), "bodyOk": duplicate_stop.get("bodyOk")},
    )
    evidence.append(
        f"停租：显式 `stop()` 返回成功并暂停/失活，随后 1.2s 新媒体请求 {quiet_after_stop}；停止后无新增 plan/renew，续租探测 403 `lease_invalid`，重复 stop 幂等成功"
    )
    channel_qa._scenario(
        scenarios,
        "stop-lease-verification",
        checks,
        {"new_media_after_stop": quiet_after_stop},
    )

    # 5. Global isolation and zero-egress accounting.
    final_counts = backend.fetch_counts()
    counts = qa_mod._counts_delta(report["initial_node_counts"], final_counts)
    site_events = cluster.ledger_snapshot("site")
    media_events = cluster.ledger_snapshot("media")
    trap_events = cluster.ledger_snapshot("trap")
    media_summary = media_mod.summarize_events(media_events)
    site_summary = media_mod.summarize_events(site_events)
    trap_summary = media_mod.summarize_events(trap_events)
    report["browser_summary"] = tracker.summary()
    browser_summary = report["browser_summary"]

    checks = []
    qa_mod._add_media_ledger_checks(checks, media_summary)
    qa_mod._add_trap_check(checks, trap_events)
    qa_mod._add_browser_checks(checks, browser_summary)
    qa_mod._add_node_count_check(checks, counts, gaps)
    api_paths = qa_mod._api_path_summary(site_events)
    proxy_hits = int((site_summary.get("routes") or {}).get("proxy_trap", 0))
    counts_probe_hits = int((site_summary.get("routes") or {}).get("counts_endpoint_blocked", 0))
    qa_mod._check(checks, "site-no-hidden-proxy", proxy_hits == 0, {"proxy_trap_requests": proxy_hits})
    qa_mod._check(checks, "counts-endpoint-not-exposed", counts_probe_hits == 0, {"blocked_probes": counts_probe_hits})
    api_events = [event for event in site_events if event.get("route") == "api"]
    api_auth_ok = bool(api_events) and all(
        event.get("has_cookie") is True
        and event.get("has_csrf") is True
        and event.get("origin_kind") == "site"
        and event.get("forwarded_origin_preserved") is True
        and event.get("forwarded_host_preserved") is True
        and event.get("injected_pilot_origin") is True
        for event in api_events
    )
    qa_mod._check(checks, "api-auth-binding-preserved", api_auth_ok, {"api_requests": len(api_events)})
    initial_counts = report.get("initial_node_counts") or {}
    initial_attempts = initial_counts.get("attempts")
    final_attempts = final_counts.get("attempts")
    node_endpoints_known = (
        initial_counts.get("status") == "known"
        and final_counts.get("status") == "known"
        and isinstance(initial_attempts, int)
        and not isinstance(initial_attempts, bool)
        and isinstance(final_attempts, int)
        and not isinstance(final_attempts, bool)
    )
    if node_endpoints_known:
        qa_mod._check(
            checks,
            "node-outbound-initial-and-final-known-zero",
            initial_attempts == 0 and final_attempts == 0 and int(counts.get("delta", 1)) == 0,
            {
                "initial_attempts": initial_attempts,
                "final_attempts": final_attempts,
                "delta": counts.get("delta"),
            },
        )
    else:
        unknown_reason = "Node outbound counts unavailable before or after run"
        checks.append(
            {
                "name": "node-outbound-initial-and-final-known-zero",
                "ok": True,
                "status": "unknown",
                "reason": unknown_reason,
                "initial": initial_counts,
                "final": final_counts,
            }
        )
        if unknown_reason not in gaps:
            gaps.append(unknown_reason)
    guard_state = report["network_guard"]
    qa_mod._check(
        checks,
        "browser-network-guard-blocked-zero-external-attempts",
        guard_state.get("aborted") == 0,
        {"blocked_attempts": guard_state.get("aborted"), "allowed_requests": guard_state.get("allowed")},
    )
    qa_mod._check(
        checks,
        "media-routes-anonymous-and-direct",
        int(media_summary.get("requests", 0)) >= 6
        and int(media_summary.get("requests_with_cookie", 0)) == 0
        and int(media_summary.get("requests_with_authorization", 0)) == 0
        and int((media_summary.get("routes") or {}).get("media_live", 0)) >= 1
        and int((media_summary.get("routes") or {}).get("media_vod", 0)) >= 1,
        {
            "requests": int(media_summary.get("requests", 0)),
            "routes": media_summary.get("routes") or {},
        },
    )
    qa_mod._check(
        checks,
        "browser-no-external-network-or-cert-failure",
        int(browser_summary.get("external_requests", 0)) == 0
        and int(browser_summary.get("trap_requests", 0)) == 0
        and not any(
            "CERT" in str(reason) or "SSL" in str(reason)
            for reason in (browser_summary.get("failure_reasons") or {}).keys()
        ),
        {
            "external_requests": int(browser_summary.get("external_requests", 0)),
            "trap_requests": int(browser_summary.get("trap_requests", 0)),
            "failure_reasons": browser_summary.get("failure_reasons") or {},
        },
    )
    evidence.append(
        "隔离与零出站：媒体请求 {} 次且 Cookie/Authorization 均为 0；代理陷阱 {}、禁止陷阱 {}、浏览器外部请求 {}；Node 控制面出站 attempts={}；"
        "证书采用临时回环 SPKI 精确固定，未忽略外部证书".format(
            int(media_summary.get("requests", 0)),
            proxy_hits,
            len(trap_events),
            int(browser_summary.get("external_requests", 0)),
            int(final_counts.get("attempts")) if final_counts.get("status") == "known" and isinstance(final_counts.get("attempts"), int) else "unknown",
        )
    )
    channel_qa._scenario(
        scenarios,
        "isolation-and-zero-egress",
        checks,
        {
            "media": media_summary,
            "site_routes": site_summary.get("routes") or {},
            "trap_requests": len(trap_events),
            "browser": browser_summary,
            "node_outbound": counts,
            "network_guard": guard_state,
            "api_paths": api_paths,
        },
    )


def _write_results(root: Path, report: dict[str, Any]) -> None:
    gaps = list(dict.fromkeys(str(item) for item in (report.get("gaps") or [])))
    status_cn = {
        "pass": "通过",
        "fail": "失败",
        "blocked": "阻塞",
        "pass_with_gaps": "通过（有缺口）",
    }.get(str(report.get("status")), str(report.get("status")))
    browser = report.get("browser") or {}
    stats = report.get("stats") or {}
    duration_value = stats.get("duration_s")
    duration_text = f"{duration_value:.1f}s" if isinstance(duration_value, (int, float)) else "n/a"
    lines: list[str] = [
        "# MyTV 0.17.2 D2 直连试点长播与租约耐受验证",
        "",
        f"- 结论：**{status_cn}**（`{report.get('status')}`）",
        f"- 生成时间（UTC）：`{report.get('generated_at')}`",
        f"- 代码状态：分支 `{report.get('git', {}).get('branch') or 'unknown'}`，HEAD `{report.get('git', {}).get('commit') or 'unknown'}`；未提交、未推送、未部署",
        f"- 浏览器：{browser.get('name') or 'unknown'} {browser.get('version') or 'unknown'}（source: `{browser.get('source') or 'unknown'}`，真实无头运行）；证书模式 `{browser.get('certificate_mode') or 'unknown'}`，主机解析 `{browser.get('host_resolver') or 'unknown'}`",
        "- Node 环境：`MYTV_PILOT_CHANNELS=live,vod,music,radio`，`MYTV_PILOT_MAX_CONCURRENT=2`（与 `channel_qa.py` 相同）",
        "- 范围：仅本机回环临时 HTTPS、合成 HLS/WAV、实际启动的真实无头浏览器和隔离 Node 控制面；未改生产入口、默认行为、真实账号或真实来源",
        f"- 总耗时：约 {duration_text}",
        "",
        "## 固定隔离与计时边界",
        "",
        "- 三个临时回环 HTTPS Origin 分别承载站点/API、合成媒体与禁止访问陷阱；所有媒体请求仅由隔离的真实无头浏览器发出。",
        "- 浏览器进程使用 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`、`--no-proxy-server` 与临时证书 SPKI 精确固定；未使用全量忽略证书选项。",
        "- 浏览器上下文额外安装 URL 守卫，只允许站点 Origin 与媒体 Origin；任何外部 HTTP(S) 请求会在发出前中止并计入隔离检查。",
        "- 续租计时不注入假时钟：脚本实际等待控制面返回的 `lease.renewAfter`，再核对续租请求时间与播放进度。",
        "- 断网以浏览器上下文 `offline` 模拟，明确区分“恢复联网后是否自动重播”和“用户显式手动重播”；本测试不声称模拟操作系统飞行模式或真实网络切换。",
        "",
        "## 检查结果",
        "",
        "| 场景 | 检查 | 结果 |",
        "| --- | --- | --- |",
    ]
    for scenario in report.get("scenarios") or []:
        for check in scenario.get("checks") or []:
            status = "PASS" if check.get("ok") else "FAIL"
            if check.get("ok") and check.get("status") == "unknown":
                status = "UNKNOWN"
            lines.append(f"| `{scenario.get('id')}` | `{check.get('name')}` | {status} |")
    lines.extend(["", "## 关键证据", ""])
    lines.extend([f"- {item}" for item in (report.get("evidence") or [])] or ["- 无"])
    lines.extend(
        [
            "",
            "## 统计与隔离汇总",
            "",
            f"- 检查总数：{stats.get('checks_total', 0)}；通过：{stats.get('checks_passed', 0)}；失败：{stats.get('checks_failed', 0)}；未知：{stats.get('checks_unknown', 0)}",
            f"- 实际续租验证：首次播放到续租请求 {stats.get('renew_elapsed_ms', 'n/a')} ms；网页连续采样 {stats.get('renewal_samples', 'n/a')} 次；离线到续租失败观测 {stats.get('offline_duration_ms', 'n/a')} ms",
            f"- Node 控制面出站：初始 {stats.get('node_initial_attempts', 'n/a')}，最终 {stats.get('node_final_attempts', 'n/a')}；只有初末均已知且 attempts 均为 0 才通过",
            "- 媒体/陷阱/控制面统计见脚本标准输出 JSON；报告中不保存临时端口、会话 Cookie、CSRF 或合成租约原始 ID。",
            "",
            "## 历史异常与原因",
            "",
        ]
    )
    for item in report.get("history_notes") or []:
        lines.append(
            f"- `{item.get('stage')}`：{item.get('symptom')}；原因：{item.get('cause')}；处理：{item.get('resolution')}"
        )
    lines.extend(
        [
            "",
            "## 缺口与未验证项",
            "",
        ]
    )
    lines.extend([f"- {gap}" for gap in gaps] or ["- 无"])
    (root / "scripts/direct-pilot/ENDURANCE.md").write_text("\n".join(lines) + "\n", encoding="utf-8")



def _mark_missing_scenarios_unknown(report: dict[str, Any], reason: str) -> None:
    present = {str(item.get("id")) for item in (report.get("scenarios") or [])}
    for scenario_id in EXPECTED_SCENARIOS:
        if scenario_id in present:
            continue
        report["scenarios"].append(
            {
                "id": scenario_id,
                "ok": False,
                "checks": [
                    {
                        "name": "scenario-not-run",
                        "ok": True,
                        "status": "unknown",
                        "reason": reason,
                    }
                ],
                "stats": {},
            }
        )


def _early(root: Path, report: dict[str, Any], args: argparse.Namespace, message: str, code: int = 1) -> tuple[int, dict[str, Any]]:
    report["gaps"].append(message)
    _mark_missing_scenarios_unknown(report, message)
    report["status"] = "blocked" if code == 2 else "fail"
    report["ok"] = False
    if args.results:
        _write_results(root, report)
    return code, report


def run_endurance(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    started = time.monotonic()
    root = Path(__file__).resolve().parents[2]
    report: dict[str, Any] = {
        "version": "0.17.2-direct-pilot-d2-endurance",
        "generated_at": qa_mod._now_iso(),
        "status": "blocked",
        "ok": False,
        "git": {
            "branch": qa_mod._git_value(root, ["branch", "--show-current"]),
            "commit": qa_mod._git_value(root, ["rev-parse", "--short", "HEAD"]),
        },
        "dependencies": {},
        "browser": {},
        "browser_summary": {},
        "initial_node_counts": {},
        "network_guard": {},
        "scenarios": [],
        "evidence": [],
        "gaps": [],
        "history_notes": [dict(item) for item in HISTORY_NOTES],
        "stats": {},
    }
    ready, missing = _wait_required(root, args.wait_deps)
    report["dependencies"] = {"required": list(ENDURANCE_DEPS), "missing": missing, "ready": ready}
    if not ready:
        return _early(root, report, args, "缺少并行依赖：" + ", ".join(missing), 2)

    boundary = [
        "仅验证本机回环临时 HTTPS 与实际启动的真实无头浏览器合成媒体；不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。",
        "live-1/live-2 使用循环滑动窗口加密合成 HLS，未验证真实低延迟直播、长时漂移或上游更新；VOD 与音频夹具均为有限合成内容。",
        "断网由浏览器上下文离线模拟，未验证操作系统飞行模式、网络接口切换、后台/前台切换或移动端切网。",
        "离线续租失败后，终端按失败关闭策略停播；该次失败 stop 请求无法到达控制面，旧服务端租约仍按 TTL 自然失效。未在本次验证中强制等待完整 120 秒离线 TTL 后再重播。",
        "本次使用 MYTV_PILOT_MAX_CONCURRENT=2 与 channel_qa.py 对齐；未验证 maxConcurrent=1 时离线失败遗留租约的并发额度行为。",
        "未执行提交、推送、合并、部署或生产入口切换；真实线上零媒体流量仍需现场监测证据。",
    ]

    cluster = media_mod.PilotCluster(root, keep_temp=args.keep_temp)
    backend: qa_mod.NodeBackend | None = None
    browser = None
    context = None
    try:
        _say("preparing loopback HTTPS synthetic fixtures")
        cluster.prepare().start()
        selfcheck = media_mod.run_media_self_check(cluster)
        failed_self = [check.get("name") for check in (selfcheck.get("checks") or []) if not check.get("ok")]
        report["media_self_check"] = {
            "ok": bool(selfcheck.get("ok")),
            "checks_total": len(selfcheck.get("checks") or []),
            "checks_failed": len(failed_self),
            "failed": failed_self,
        }
        if not selfcheck.get("ok"):
            return _early(root, report, args, "媒体夹具自检失败：" + ", ".join(str(item) for item in failed_self))
        cluster.reset_ledgers()

        _say("starting local isolated Node control plane")
        backend = _start_backend(root, cluster.media_origin, args.node_timeout)
        try:
            cluster.configure_node(backend.port, backend.csrf)
        except Exception as error:
            return _early(root, report, args, "Node 控制面启动失败：" + qa_mod._make_sanitizer(cluster, backend)(f"{type(error).__name__}: {error}"))
        sanitize = qa_mod._make_sanitizer(cluster, backend)
        report["initial_node_counts"] = backend.fetch_counts()

        try:
            from playwright.sync_api import sync_playwright
        except ImportError as error:
            return _early(root, report, args, "缺少 Python Playwright：" + type(error).__name__)

        with sync_playwright() as playwright:
            try:
                _say("launching real headless browser with loopback certificate SPKI pin")
                spki_hash = _certificate_spki_sha256(cluster.cert_path)
                browser, report["browser"] = _launch_pinned_browser(playwright, spki_hash)
                # Deliberately do NOT enable ignore_https_errors. Only the
                # temporary loopback certificate SPKI is pinned at launch.
                context = browser.new_context(
                    ignore_https_errors=False,
                    service_workers="block",
                    viewport={"width": 1100, "height": 900},
                )
                report["network_guard"] = _install_network_guard(context, cluster)
                qa_mod._install_csp_observer(context, cluster)
                report["cookie_policy"] = qa_mod._install_browser_cookie(context, cluster, backend.cookie)
                tracker = qa_mod.BrowserTracker(cluster, sanitize)
                page, _ = qa_mod._open_pilot_page(context, cluster, tracker, sanitize)
                page.evaluate(JS_OBSERVE)
                try:
                    _run_scenarios(page, context, cluster, backend, tracker, report, args, sanitize)
                finally:
                    try:
                        page.close()
                    except Exception:
                        pass
                report["browser_summary"] = tracker.summary()
            except Exception as error:
                message = sanitize(f"{type(error).__name__}: {error}")
                report["gaps"].append("长播验证异常：" + message)
                _mark_missing_scenarios_unknown(report, "长播验证异常中止：" + message)
                report["status"] = "fail"
                report["ok"] = False
                try:
                    report["browser_summary"] = tracker.summary()
                except Exception:
                    pass
                if backend is not None:
                    try:
                        report["final_node_counts"] = backend.fetch_counts()
                    except Exception:
                        pass
                if args.results:
                    _write_results(root, report)
                return 1, report
            finally:
                if context is not None:
                    try:
                        context.close()
                    except Exception:
                        pass
                if browser is not None:
                    try:
                        browser.close()
                    except Exception:
                        pass

        if backend is not None:
            try:
                report["final_node_counts"] = backend.fetch_counts()
            except Exception as error:
                report["gaps"].append("最终 Node 出站计数不可用：" + sanitize(f"{type(error).__name__}: {error}"))

        total = sum(len(s.get("checks") or []) for s in report["scenarios"])
        passed = sum(1 for s in report["scenarios"] for c in s.get("checks") or [] if c.get("ok"))
        failed = sum(1 for s in report["scenarios"] for c in s.get("checks") or [] if not c.get("ok"))
        unknown = sum(
            1
            for s in report["scenarios"]
            for c in s.get("checks") or []
            if c.get("ok") and c.get("status") == "unknown"
        )
        renew_stats = next((s.get("stats") or {} for s in report["scenarios"] if s.get("id") == "long-play-real-renewal"), {})
        offline_stats = next((s.get("stats") or {} for s in report["scenarios"] if s.get("id") == "offline-fail-closed-manual-recovery"), {})
        report["scenarios"] and None
        for scenario in report["scenarios"]:
            if isinstance(scenario.get("stats"), dict) and "duration_ms" not in scenario["stats"]:
                scenario["stats"]["duration_ms"] = 0
        report["aggregate"] = {"checks_total": total, "checks_passed": passed, "checks_failed": failed, "checks_unknown": unknown}
        initial_counts = report.get("initial_node_counts") or {}
        final_counts = report.get("final_node_counts") or {}
        initial_attempts = initial_counts.get("attempts")
        final_attempts = final_counts.get("attempts")
        node_counts_known_zero = (
            initial_counts.get("status") == "known"
            and final_counts.get("status") == "known"
            and isinstance(initial_attempts, int)
            and not isinstance(initial_attempts, bool)
            and isinstance(final_attempts, int)
            and not isinstance(final_attempts, bool)
            and initial_attempts == 0
            and final_attempts == 0
        )
        report["stats"] = {
            "checks_total": total,
            "checks_passed": passed,
            "checks_failed": failed,
            "checks_unknown": unknown,
            "duration_s": round(time.monotonic() - started, 3),
            "renew_elapsed_ms": renew_stats.get("renew_elapsed_ms"),
            "renewal_samples": renew_stats.get("samples"),
            "offline_duration_ms": offline_stats.get("offline_duration_ms"),
            "node_initial_status": initial_counts.get("status"),
            "node_initial_attempts": initial_attempts,
            "node_final_status": final_counts.get("status"),
            "node_final_attempts": final_attempts,
        }
        report["ok"] = failed == 0 and unknown == 0 and node_counts_known_zero
        for gap in boundary:
            if gap not in report["gaps"]:
                report["gaps"].append(gap)
        if report["ok"]:
            report["status"] = "pass_with_gaps" if report["gaps"] else "pass"
        else:
            report["status"] = "fail"
        if args.results:
            _write_results(root, report)
        return (0 if report["ok"] else 1), report
    finally:
        if backend is not None:
            try:
                backend.stop()
            except Exception:
                pass
        try:
            cluster.stop()
        except Exception:
            pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.2 D2 isolated direct-pilot endurance QA")
    parser.add_argument("--wait-deps", type=float, default=0.0, help="seconds to wait for parallel dependencies")
    parser.add_argument("--node-timeout", type=float, default=45.0, help="seconds to wait for Node startup")
    parser.add_argument("--renew-timeout", type=float, default=72.0, help="maximum real seconds to wait for the 60s renewal")
    parser.add_argument("--keep-temp", action="store_true", help="keep temporary loopback fixture directory")
    parser.add_argument("--results", action="store_true", default=True, help="write scripts/direct-pilot/ENDURANCE.md")
    parser.add_argument("--no-results", dest="results", action="store_false", help="do not write ENDURANCE.md")
    args = parser.parse_args(argv)
    code, report = run_endurance(args)
    print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
