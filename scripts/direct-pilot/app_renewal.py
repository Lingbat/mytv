#!/usr/bin/env python3
"""Local-loopback 0.17.2 renewal-failure acceptance for the live pilot.

Reuses app_demo's real product fixture (public/index.html + assets/app.js) and
the installed Chrome with only the temporary loopback SPKI pin. Starts live-1
on the real live page, waits the real 60-second lease renewal window, intercepts
POST /api/v2/playback/leases/renew with 403 lease_invalid in Playwright, then
verifies the onFailure prompt, quiet media/proxy after failure, manual retry,
lease stop, and zero Node outbound fetch attempts.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import app_demo, demo, matrix, media as media_mod, qa
except ImportError:  # pragma: no cover
    import app_demo  # type: ignore
    import demo  # type: ignore
    import matrix  # type: ignore
    import media as media_mod  # type: ignore
    import qa  # type: ignore

REPO_ROOT = Path(__file__).resolve().parents[2]
RENEW_PATH = "/api/v2/playback/leases/renew"
PLANS_PATH = "/api/v2/playback/plans"
STOP_PATH = "/api/v2/playback/leases/stop"
LIVE_SELECTORS = ("#pilot-live-1", "#pilot-live-2", "#pilot-stop", "#pilot-retry", "#pilot-status")
MIN_RENEWAL_WAIT_SECONDS = 60.0
RENEWAL_TIMEOUT_SECONDS = 90.0
QUIET_SECONDS = 1.8


def _plan_url(plan: Any) -> str:
    if not isinstance(plan, dict):
        return ""
    target = plan.get("target")
    if not isinstance(target, dict):
        return ""
    return str(target.get("url") or "")


def _media_count(cluster: media_mod.PilotCluster) -> int:
    return len(cluster.ledger_snapshot("media"))


def _site_ok_count(cluster: media_mod.PilotCluster, path: str) -> int:
    return sum(
        1 for event in cluster.ledger_snapshot("site")
        if event.get("route") == "api" and event.get("path") == path and event.get("status") == 200
    )


def _status_text(page: Any) -> str:
    return (page.locator("#pilot-status").inner_text() or "").strip()


def _wait_for_status(page: Any, predicate: Any, timeout: float = 8.0) -> str:
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        last = _status_text(page)
        if predicate(last):
            return last
        page.wait_for_timeout(100)
    return last


def _renewal_403_body() -> bytes:
    payload = {
        "version": 2,
        "error": {"code": "lease_invalid", "message": "本地孤立夹具模拟续租失效"},
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def run_renewal() -> int:
    missing = app_demo.missing_files(REPO_ROOT)
    if missing:
        print("缺少依赖: " + ", ".join(missing), file=sys.stderr)
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as error:
        print(f"缺少 Python Playwright: {type(error).__name__}", file=sys.stderr)
        return 2

    cluster = media_mod.PilotCluster(REPO_ROOT)
    backend: qa.NodeBackend | None = None
    sanitize = qa._make_sanitizer(cluster, None)
    try:
        cluster.prepare().start()
        backend = demo.DemoBackend(REPO_ROOT, cluster.media_origin, ["live"])
        backend.start(timeout=45.0)
        cluster.configure_node(backend.port, backend.csrf)
        sanitize = qa._make_sanitizer(cluster, backend)
        counts_before = backend.fetch_counts()
        matrix_app = matrix.MatrixApplication(REPO_ROOT)

        with sync_playwright() as playwright:
            browser, chrome_info = app_demo.launch_chrome(playwright, cluster, headless=True)
            try:
                if chrome_info.get("bundledFallback") is not False or chrome_info.get("certificateMode") != "loopback_spki_pin":
                    raise RuntimeError("installed_chrome_loopback_spki_required")
                fixture, context, page, tracker = app_demo.open_fixture_page(
                    browser,
                    cluster,
                    backend,
                    matrix_app,
                    role="admin",
                    admin_matrix=False,
                    direct_live=True,
                )
                try:
                    renew_hits: list[dict[str, Any]] = []

                    def handle_renew(route: Any, request: Any) -> None:
                        if request.method.upper() != "POST":
                            route.continue_()
                            return
                        renew_hits.append({"status": 403, "code": "lease_invalid", "at": time.monotonic()})
                        route.fulfill(
                            status=403,
                            headers={
                                "Content-Type": "application/json; charset=utf-8",
                                "Cache-Control": "no-store",
                            },
                            body=_renewal_403_body(),
                        )

                    page.route(re.compile(rf"^{re.escape(cluster.site_origin + RENEW_PATH)}(?:\?.*)?$"), handle_renew)
                    page.goto(cluster.site_origin + "/live", wait_until="domcontentloaded")
                    app_demo.wait_app_ready(page)
                    app_demo.wait_mounted(page)
                    for selector in LIVE_SELECTORS:
                        page.locator(selector).wait_for(state="visible", timeout=8_000)

                    initial_status = _status_text(page)
                    if not initial_status:
                        raise RuntimeError("pilot_status_initial_empty")

                    media_mark_start = _media_count(cluster)
                    opened_at = time.monotonic()
                    plan_status, plan1 = app_demo.click_expect(page, "#pilot-live-1", PLANS_PATH, "POST")
                    if plan_status != 200:
                        raise RuntimeError(f"live1_plan_http_{plan_status}")
                    target1 = _plan_url(plan1)
                    if target1 != cluster.media_origin + "/live-1.m3u8":
                        raise RuntimeError("live1_plan_target_invalid")
                    lease = plan1.get("lease") if isinstance(plan1.get("lease"), dict) else {}
                    issued_at = plan1.get("issuedAt")
                    renew_after = lease.get("renewAfter") if isinstance(lease, dict) else None
                    lease_window_ms = None
                    if isinstance(issued_at, int) and isinstance(renew_after, int):
                        lease_window_ms = renew_after - issued_at
                        if lease_window_ms != 60_000:
                            raise RuntimeError(f"unexpected_lease_renewal_window:{lease_window_ms}")

                    app_demo.wait_media_increment(cluster, media_mark_start, "live-1")
                    decode1 = app_demo.wait_decode(page)
                    playing_status = _status_text(page)
                    if "直连播放中" not in playing_status:
                        raise RuntimeError("live1_playing_status_missing")
                    print("等待真实 60 秒续租窗口…", flush=True)

                    deadline = opened_at + RENEWAL_TIMEOUT_SECONDS
                    while time.monotonic() < deadline:
                        elapsed = time.monotonic() - opened_at
                        if renew_hits and elapsed >= MIN_RENEWAL_WAIT_SECONDS:
                            break
                        page.wait_for_timeout(250)
                    elapsed = time.monotonic() - opened_at
                    if not renew_hits:
                        raise RuntimeError(f"renewal_not_intercepted_within_{elapsed:.1f}s")
                    if elapsed < MIN_RENEWAL_WAIT_SECONDS:
                        raise RuntimeError(f"renewal_wait_too_short:{elapsed:.2f}s")
                    backend_renew = [
                        event for event in cluster.ledger_snapshot("site")
                        if event.get("route") == "api" and event.get("path") == RENEW_PATH
                    ]
                    if backend_renew:
                        raise RuntimeError("renewal_reached_backend_instead_of_local_intercept")
                    print(f"续租请求已在本地拦截 elapsed={elapsed:.2f}s status=403 code=lease_invalid", flush=True)

                    failure_text = _wait_for_status(
                        page,
                        lambda text: (
                            "续租失败" in text
                            and "手动重播" in text
                            and "不会自动回退代理" in text
                        ),
                        timeout=8.0,
                    )
                    if "续租失败" not in failure_text or "手动重播" not in failure_text or "不会自动回退代理" not in failure_text:
                        raise RuntimeError("onfailure_prompt_missing:" + failure_text[:120])
                    app_demo.wait_stopped(page)

                    # Let in-flight media settle, then verify no new media/proxy/auto-plan activity.
                    page.wait_for_timeout(900)
                    media_mark = _media_count(cluster)
                    proxy_mark = len(fixture.blocked_proxy)
                    plan_mark = _site_ok_count(cluster, PLANS_PATH)
                    renew_mark = len(renew_hits)
                    page.wait_for_timeout(int(QUIET_SECONDS * 1000))
                    media_after_failure = _media_count(cluster) - media_mark
                    proxy_after_failure = len(fixture.blocked_proxy) - proxy_mark
                    plans_after_failure = _site_ok_count(cluster, PLANS_PATH) - plan_mark
                    renew_after_failure = len(renew_hits) - renew_mark
                    if media_after_failure != 0:
                        raise RuntimeError(f"media_requests_after_onfailure:{media_after_failure}")
                    if proxy_after_failure != 0 or fixture.blocked_proxy:
                        raise RuntimeError(f"proxy_requests_after_onfailure:{proxy_after_failure}")
                    if plans_after_failure != 0:
                        raise RuntimeError(f"auto_replay_plan_after_onfailure:{plans_after_failure}")
                    if renew_after_failure != 0:
                        raise RuntimeError(f"auto_renew_after_onfailure:{renew_after_failure}")

                    # Manual retry must issue a new plan and decode synthetic live again.
                    media_mark_retry = _media_count(cluster)
                    retry_status, retry_plan = app_demo.click_expect(page, "#pilot-retry", PLANS_PATH, "POST")
                    if retry_status != 200:
                        raise RuntimeError(f"manual_retry_plan_http_{retry_status}")
                    retry_target = _plan_url(retry_plan)
                    if retry_target not in (
                        cluster.media_origin + "/live-1.m3u8",
                        cluster.media_origin + "/live-2.m3u8",
                    ):
                        raise RuntimeError("manual_retry_plan_target_invalid")
                    retry_item = "live-1" if retry_target.endswith("/live-1.m3u8") else "live-2"
                    app_demo.wait_media_increment(cluster, media_mark_retry, retry_item)
                    decode_retry = app_demo.wait_decode(page)
                    retry_text = _status_text(page)
                    if "直连播放中" not in retry_text:
                        raise RuntimeError("manual_retry_playing_status_missing")

                    # Stop the retried lease and confirm quiet media afterwards.
                    media_mark_stop = _media_count(cluster)
                    stop_status, stop_body = app_demo.click_expect(page, "#pilot-stop", STOP_PATH, "POST")
                    if stop_status != 200 or stop_body.get("ok") is not True:
                        raise RuntimeError(f"lease_stop_invalid:{stop_status}")
                    app_demo.wait_stopped(page)
                    app_demo.assert_quiet_after_stop(page, cluster, media_mark_stop, "renewal-stop")
                    stop_text = _wait_for_status(
                        page,
                        lambda text: "已释放租约" in text or "服务端未确认" in text,
                        timeout=4.0,
                    )
                    if not stop_text:
                        raise RuntimeError("pilot_status_empty_after_stop")
                    released_confirmed = "已释放租约" in stop_text

                    isolation = app_demo.assert_route_isolation(fixture, tracker, page, "renewal")
                    plans_count = _site_ok_count(cluster, PLANS_PATH)
                    stops_count = _site_ok_count(cluster, STOP_PATH)
                    if plans_count < 2:
                        raise RuntimeError(f"plans_missing_for_retry:{plans_count}")
                    if stops_count < 2:
                        raise RuntimeError(f"stops_missing_for_failure_and_stop:{stops_count}")
                finally:
                    context.close()

                counts_after = backend.fetch_counts()
                counts_delta = qa._counts_delta(counts_before, counts_after)
                if counts_delta.get("status") != "known" or int(counts_delta.get("delta", 1)) != 0:
                    raise RuntimeError(f"node_outbound_not_zero:{json.dumps(counts_delta, ensure_ascii=False)}")
            finally:
                browser.close()

        summary = {
            "chromeVersion": chrome_info.get("version"),
            "chromeSource": chrome_info.get("source"),
            "certificateMode": chrome_info.get("certificateMode"),
            "loopbackOnly": True,
            "waitedSeconds": round(elapsed, 2),
            "leaseRenewalWindowMs": lease_window_ms,
            "renewIntercept": {"status": 403, "code": "lease_invalid", "count": len(renew_hits)},
            "playing": {
                "live1Width": decode1.get("videoWidth"),
                "live1Time": round(float(decode1.get("currentTime") or 0), 2),
                "playingStatus": playing_status,
            },
            "onFailure": {
                "prompt": failure_text,
                "mediaDeltaAfterFailure": media_after_failure,
                "proxyDeltaAfterFailure": proxy_after_failure,
                "autoPlansAfterFailure": plans_after_failure,
            },
            "manualRetry": {
                "http": retry_status,
                "item": retry_item,
                "width": decode_retry.get("videoWidth"),
                "time": round(float(decode_retry.get("currentTime") or 0), 2),
                "status": retry_text,
            },
            "stop": {
                "http": stop_status,
                "ok": bool(stop_body.get("ok")),
                "releasedConfirmed": released_confirmed,
                "status": stop_text,
                "mediaAfterStop": 0,
            },
            "isolation": isolation,
            "siteLedger": {"plans": plans_count, "stops": stops_count, "renewBackendPassthrough": len(backend_renew)},
            "nodeOutbound": {
                "before": counts_before.get("attempts"),
                "after": counts_after.get("attempts"),
                "delta": counts_delta.get("delta"),
            },
            "blockedProxy": len(fixture.blocked_proxy),
        }
        print(f"renewal PASS chrome={sanitize(str(chrome_info.get('version')))} source={chrome_info.get('source')} spki=loopback_pin resolver=loopback_only headless=true")
        print(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as error:
        print("FAIL: " + sanitize(f"{type(error).__name__}: {error}"), file=sys.stderr)
        return 1
    finally:
        if backend is not None:
            backend.stop()
        cluster.stop()


if __name__ == "__main__":
    raise SystemExit(run_renewal())
