#!/usr/bin/env python3
"""Isolated 0.17.1 four-channel direct-pilot QA harness.

Uses only loopback HTTPS synthetic media, real headless Chrome, and the local
NodeBackend with MYTV_PILOT_CHANNELS=live,vod,music,radio and
MYTV_PILOT_MAX_CONCURRENT=2. Never writes production state or real data.
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True
try:
    from . import media as media_mod, qa as qa_mod
except ImportError:
    import media as media_mod  # type: ignore
    import qa as qa_mod  # type: ignore

CHANNEL_DEPS = (
    "scripts/direct-pilot/server.mjs", "scripts/direct-pilot/player.js",
    "scripts/direct-pilot/channels.js", "scripts/direct-pilot/video-channels.js",
    "scripts/direct-pilot/audio-channels.js", "scripts/media-lab/playback-v2-lab.js",
    "node_modules/hls.js/dist/hls.min.js", "public/assets/vod-library.js",
    "public/assets/audio-session.js", "public/assets/music-preferences.js",
)
NODE_ENV = {"MYTV_PILOT_CHANNELS": "live,vod,music,radio", "MYTV_PILOT_MAX_CONCURRENT": "2"}
ENABLED = ["live", "vod", "music", "radio"]

JS_MOUNT = r"""async ({enabledChannels, fresh}) => {
  const mod = await import('/scripts/direct-pilot/channels.js');
  if (typeof mod.mountChannelPilot !== 'function') return {ok:false, error:'mountChannelPilot_missing'};
  const main = fresh ? document.createElement('video') : document.querySelector('video');
  if (!main) return {ok:false, error:'video_element_missing'};
  if (fresh) { main.muted = true; main.playsInline = true; main.preload = 'auto'; main.id = 'pilot-channel-secondary'; document.body.appendChild(main); }
  const extra = document.createElement('video'); extra.muted = true; extra.playsInline = true; extra.preload = 'auto'; extra.id = 'pilot-extra-media'; document.body.appendChild(extra);
  const opts = {element: main, csrf: window.__PILOT__.csrf, mediaOrigin: window.__PILOT__.mediaOrigin, Hls: window.Hls};
  if (enabledChannels !== undefined) opts.enabledChannels = enabledChannels;
  const controller = mod.mountChannelPilot(opts), num = v => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(3)) : null;
  const media = el => ({hasSource: Boolean(el && el.currentSrc), srcPath: el && el.currentSrc ? (String(el.currentSrc).startsWith('blob:') ? 'blob' : (() => { try { return new URL(el.currentSrc).pathname; } catch { return 'other'; } })()) : '', currentTime: num(el && el.currentTime), duration: num(el && el.duration), paused: Boolean(el && el.paused), ended: Boolean(el && el.ended), readyState: Number((el && el.readyState) || 0), error: el && el.error ? el.error.code : null});
  const snap = () => { let s = {}; try { s = controller.snapshot() || {}; } catch {} const sp = s.split ? {itemId: s.split.itemId ?? null, status: s.split.status ?? null, active: Boolean(s.split.active), paused: Boolean(s.split.paused), currentTime: num(s.split.currentTime)} : null; return {main: media(main), extra: media(extra), status: s.status ?? null, channel: s.channel ?? null, itemId: s.itemId ?? null, split: sp, enabledChannels: Array.isArray(s.enabledChannels) ? [...s.enabledChannels] : [], errorCode: s.errorCode ?? null}; };
  const pick = v => { if (v == null || ['boolean', 'number', 'string'].includes(typeof v)) return v ?? null; if (typeof v !== 'object') return null; const o = {}; for (const k of ['ok', 'reason', 'itemId', 'status', 'bytes', 'prefetch']) if (k in v) o[k] = v[k]; return Object.keys(o).length ? o : null; };
  window.__channel = {controller, main, extra}; window.__channelSnap = snap;
  window.__channelCall = async ({method, args = [], timeoutMs = 17000}) => {
    const fn = controller && controller[method]; if (typeof fn !== 'function') return {ok:false, error:{name:'Error', code:'method_missing', message:String(method)}, snapshot:snap()};
    let timer = null; const timeout = new Promise(r => { timer = setTimeout(() => r({ok:false, error:{name:'QATimeout', code:'qa_timeout', message:String(method)}, snapshot:snap()}), timeoutMs); });
    const invoked = (async () => { try { const value = await fn.apply(controller, (Array.isArray(args) ? args : []).map(v => v === '__EXTRA__' ? extra : v)); return {ok:true, result:pick(value), snapshot:snap()}; } catch (e) { return {ok:false, error:{name:String(e?.name || 'Error'), code:typeof e?.code === 'string' ? e.code : null, message:String(e?.message || '').slice(0, 160)}, snapshot:snap()}; } })();
    const out = await Promise.race([invoked, timeout]); if (timer !== null) clearTimeout(timer); return out;
  };
  const initial = snap(); return {ok:true, enabledChannels: initial.enabledChannels, methods: Object.keys(controller).sort()};
}"""
JS_RAPID = r"""async () => {
  const c = window.__channel.controller, ids = ['live-2', 'vod-1', 'live-1'];
  const results = await Promise.all(ids.map(id => c.play(id).then(() => ({id, ok:true})).catch(e => ({id, ok:false, code:e && typeof e.code === 'string' ? e.code : null}))));
  return {results, snapshot: window.__channelSnap()};
}"""

def _wait_required(root: Path, seconds: float) -> tuple[bool, list[str]]:
    missing = lambda: [p for p in CHANNEL_DEPS if not (root / p).is_file() or (root / p).stat().st_size == 0]
    miss, deadline = missing(), time.monotonic() + max(0.0, seconds)
    while miss and time.monotonic() < deadline:
        time.sleep(0.5); miss = missing()
    return not miss, miss

def _start_backend(root: Path, origin: str, timeout: float) -> Any:
    backend, saved = qa_mod.NodeBackend(root, origin), {k: os.environ.get(k) for k in NODE_ENV}
    os.environ.update(NODE_ENV)
    try:
        backend.start(timeout=timeout)
    finally:
        for k, v in saved.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
    return backend

def _marks(cluster: Any) -> dict[str, int]:
    return {k: len(cluster.ledger_snapshot(k)) for k in ("site", "media", "trap")}

def _delta(cluster: Any, marks: dict[str, int]) -> dict[str, list[dict[str, Any]]]:
    return {k: cluster.ledger_snapshot(k)[marks[k]:] for k in ("site", "media", "trap")}

def _routes(events: list[dict[str, Any]]) -> dict[str, int]:
    return dict(sorted(collections.Counter(str(e.get("route", "")) for e in events).items()))

def _match(events: list[dict[str, Any]], **want: Any) -> bool:
    for e in events:
        ok = True
        for k, v in want.items():
            ev = e.get(k)
            ok = ok and (ev in v if isinstance(v, (tuple, list, set)) else ev == v)
        if ok: return True
    return False

def _snap(page: Any) -> dict[str, Any]:
    try:
        v = page.evaluate("() => window.__channelSnap()")
        return v if isinstance(v, dict) else {}
    except Exception:
        return {}

def _call(page: Any, method: str, args: list[Any] | None = None, timeout_ms: int = 17000) -> dict[str, Any]:
    try:
        v = page.evaluate("(o) => window.__channelCall(o)", {"method": method, "args": args or [], "timeoutMs": timeout_ms})
        return v if isinstance(v, dict) else {"ok": False, "error": {"code": "invalid_page_result"}, "snapshot": _snap(page)}
    except Exception as e:
        return {"ok": False, "error": {"name": type(e).__name__, "code": "page_evaluate_failed"}, "snapshot": _snap(page)}

def _ct(s: dict[str, Any], slot: str = "main") -> float:
    try:
        return float((s.get(slot) or {}).get("currentTime") or 0.0)
    except Exception:
        return 0.0

def _mut(page: Any, fn: Any, timeout: float = 5.0) -> dict[str, Any]:
    deadline, latest = time.monotonic() + timeout, _snap(page)
    while time.monotonic() < deadline:
        if fn(latest): return latest
        time.sleep(0.15); latest = _snap(page)
    return latest

def _progress(page: Any, slot: str = "main", minimum: float = 0.15, timeout: float = 6.0) -> tuple[dict[str, Any], dict[str, Any], float]:
    start, base, latest, deadline = _snap(page), 0.0, _snap(page), time.monotonic() + timeout
    base, latest = _ct(start, slot), start
    while time.monotonic() < deadline:
        time.sleep(0.15); latest = _snap(page)
        if _ct(latest, slot) >= base + minimum: break
    return start, latest, _ct(latest, slot) - base

def _dual(page: Any, minimum: float = 0.15, timeout: float = 6.0) -> tuple[dict[str, Any], float, float]:
    start, latest, deadline = _snap(page), _snap(page), time.monotonic() + timeout
    bm, be = _ct(start), _ct(start, "extra")
    while time.monotonic() < deadline:
        time.sleep(0.15); latest = _snap(page)
        if _ct(latest) >= bm + minimum and _ct(latest, "extra") >= be + minimum: break
    return latest, _ct(latest) - bm, _ct(latest, "extra") - be

def _quiet(cluster: Any, settle: float = 0.55, window: float = 0.4) -> int:
    time.sleep(settle); first = len(cluster.ledger_snapshot("media")); time.sleep(window)
    return len(cluster.ledger_snapshot("media")) - first

def _mount(page: Any, enabled: list[str] | None = None, fresh: bool = False) -> dict[str, Any]:
    payload: dict[str, Any] = {"fresh": fresh}
    if enabled is not None: payload["enabledChannels"] = enabled
    try:
        v = page.evaluate(JS_MOUNT, payload)
        return v if isinstance(v, dict) else {"ok": False, "error": "invalid_mount_result"}
    except Exception as e:
        return {"ok": False, "error": type(e).__name__}

def _scenario(scenarios: list[dict[str, Any]], sid: str, checks: list[dict[str, Any]], stats: dict[str, Any] | None = None) -> None:
    scenarios.append({"id": sid, "ok": bool(checks) and all(bool(c.get("ok")) for c in checks), "checks": checks, "stats": stats or {}})

def _play_progress(page: Any, checks: list[dict[str, Any]], item_id: str, want_src: str, *, timeout: int = 17000, minimum: float = 0.16, prog_timeout: float = 6.0) -> tuple[dict[str, Any], dict[str, Any], float]:
    res = _call(page, "play", [item_id], timeout); snap = res.get("snapshot") or {}; main = snap.get("main") or {}
    qa_mod._check(checks, f"{item_id}-play-resolves", bool(res.get("ok")) and snap.get("itemId") == item_id and main.get("paused") is False and main.get("error") is None and main.get("srcPath") == want_src, {"itemId": snap.get("itemId"), "src": main.get("srcPath"), "error": res.get("error")})
    _, prog, delta = _progress(page, "main", minimum, prog_timeout)
    qa_mod._check(checks, f"{item_id}-real-progress", delta >= minimum - 0.03 and not (prog.get("main") or {}).get("paused"), {"delta": round(delta, 3), "currentTime": _ct(prog)})
    return res, prog, delta

def _live_flow(page: Any, cluster: Any, scenarios: list[dict[str, Any]], evidence: list[str]) -> None:
    checks: list[dict[str, Any]] = []; chk = lambda n, ok, d=None: qa_mod._check(checks, n, ok, d)
    mount = _mount(page, ENABLED, fresh=False)
    chk("channels-mount-and-api", mount.get("ok") is True and {"play", "stop", "seek", "pause", "resume", "openSplit", "closeSplit", "snapshot", "prefetchNext"}.issubset(set(mount.get("methods") or [])), {"methods": mount.get("methods"), "error": mount.get("error")})
    chk("channels-explicit-enabled-list", mount.get("enabledChannels") == ENABLED, {"enabled": mount.get("enabledChannels")})
    _scenario(scenarios, "channels-mount", checks)

    checks = []; chk = lambda n, ok, d=None: qa_mod._check(checks, n, ok, d); marks = _marks(cluster)
    _, _, live_delta = _play_progress(page, checks, "live-1", "blob", minimum=0.18)
    events = _delta(cluster, marks); routes = _routes(events["media"])
    chk("live-hls-direct-routes", int(routes.get("media_live", 0)) >= 1 and int(routes.get("media_live_variant", 0)) >= 1 and int(routes.get("media_segment", 0)) >= 1 and int(routes.get("media_key", 0)) >= 1 and _match(events["media"], route="media_live", item_id="live-1", path="/live-1.m3u8", status=200), {"routes": routes})
    rapid = page.evaluate(JS_RAPID); rsnap, results = rapid.get("snapshot") or {}, rapid.get("results") or []
    chk("rapid-switch-final-item", bool(results) and results[-1].get("ok") is True and rsnap.get("itemId") == "live-1" and rsnap.get("errorCode") is None, {"outcomes": results, "itemId": rsnap.get("itemId"), "errorCode": rsnap.get("errorCode")})
    _, rapid_prog, rapid_delta = _progress(page, "main", 0.16, 6.0)
    chk("rapid-switch-real-progress", rapid_delta >= 0.13 and not (rapid_prog.get("main") or {}).get("paused"), {"delta": round(rapid_delta, 3), "paused": (rapid_prog.get("main") or {}).get("paused")})
    evidence.append(f"直播：`live-1` 真实进度 +{live_delta:.2f}s；快速切台 `live-2 -> vod-1 -> live-1` 最终 `live-1` 继续 +{rapid_delta:.2f}s；HLS 路由 {routes}")

    marks = _marks(cluster); opened = _call(page, "openSplit", ["__EXTRA__", "live-2"], 17000)
    osnap = opened.get("snapshot") or {}; split = osnap.get("split") or {}; extra = osnap.get("extra") or {}
    chk("split-open-live-2", bool(opened.get("ok")) and split.get("itemId") == "live-2" and split.get("active") is True and extra.get("paused") is False and extra.get("error") is None, {"split": split, "extra": extra, "error": opened.get("error")})
    dual, dual_main, dual_extra = _dual(page, 0.16, 6.0)
    chk("split-both-real-progress", dual_main >= 0.13 and dual_extra >= 0.13 and not (dual.get("main") or {}).get("paused") and not (dual.get("extra") or {}).get("paused"), {"main_delta": round(dual_main, 3), "extra_delta": round(dual_extra, 3)})
    sevents = _delta(cluster, marks); splans = [e for e in sevents["site"] if e.get("route") == "api" and e.get("path") == "/api/v2/playback/plans" and int(e.get("status", 500)) < 400]
    chk("split-second-lease-and-live-2", bool(splans) and _match(sevents["media"], route="media_live", item_id="live-2", path="/live-2.m3u8", status=200), {"plans": len(splans), "routes": _routes(sevents["media"])})
    closed = _call(page, "closeSplit", [], 8000); csnap = closed.get("snapshot") or {}
    _, after_close, close_delta = _progress(page, "main", 0.12, 4.0); eb = _ct(_snap(page), "extra"); time.sleep(0.35); ea = _ct(_snap(page), "extra")
    chk("split-close-stops-extra", bool(closed.get("ok")) and csnap.get("split") is None and ((csnap.get("extra") or {}).get("paused") is True or (csnap.get("extra") or {}).get("hasSource") is False) and abs(ea - eb) <= 0.08, {"extra": csnap.get("extra"), "extra_delta": round(ea - eb, 3)})
    chk("split-close-main-continues", close_delta >= 0.1 and not (after_close.get("main") or {}).get("paused") and after_close.get("itemId") == "live-1", {"delta": round(close_delta, 3), "itemId": after_close.get("itemId")})
    stopped = _call(page, "stop", [], 8000); ssnap = stopped.get("snapshot") or {}; quiet = _quiet(cluster)
    chk("stop-quiescent", bool(stopped.get("ok")) and (ssnap.get("main") or {}).get("paused") is True and ssnap.get("split") is None and quiet == 0, {"paused": (ssnap.get("main") or {}).get("paused"), "new_media_requests": quiet})
    evidence.append(f"分屏：`openSplit(extra,'live-2')` 双画面 +{dual_main:.2f}s/+{dual_extra:.2f}s，第二租约 plans={len(splans)}；`closeSplit()` 后副屏停止、主屏继续 +{close_delta:.2f}s；`stop()` 后新请求 {quiet}")
    _scenario(scenarios, "live-progress-rapid-switch-split", checks, {"routes": routes, "rapid": results})

def _vod_flow(page: Any, cluster: Any, scenarios: list[dict[str, Any]], evidence: list[str], gaps: list[str]) -> None:
    checks: list[dict[str, Any]] = []; chk = lambda n, ok, d=None: qa_mod._check(checks, n, ok, d); marks = _marks(cluster)
    _, _, vdelta = _play_progress(page, checks, "vod-1", "blob", timeout=18000, minimum=0.18)
    events = _delta(cluster, marks); routes = _routes(events["media"])
    chk("vod-hls-direct-routes", int(routes.get("media_vod", 0)) >= 1 and int(routes.get("media_variant", 0)) >= 1 and int(routes.get("media_segment", 0)) >= 1 and int(routes.get("media_key", 0)) >= 1 and _match(events["media"], route="media_vod", item_id="vod-1", path="/vod-1.m3u8", status=200), {"routes": routes})

    pf_marks, before_pf = _marks(cluster), _snap(page); pf = _call(page, "prefetchNext", [], 8000)
    if (pf.get("error") or {}).get("code") == "method_missing":
        chk("vod-prefetchNext-master-manifest", False, {"reason": "prefetchNext_missing"}); chk("vod-prefetchNext-no-preempt", False, {"reason": "prefetchNext_missing"})
        gaps.append("controller.prefetchNext 尚未实现或未导出，补充实现后需重跑本项")
    else:
        pevents = _delta(cluster, pf_marks); masters = [e for e in pevents["media"] if e.get("route") == "media_vod" and e.get("item_id") == "vod-2" and e.get("path") == "/vod-2.m3u8"]
        pfres = pf.get("result") if isinstance(pf.get("result"), dict) else {}; pf_bytes = pfres.get("bytes")
        bytes_ok = isinstance(pf_bytes, int) and not isinstance(pf_bytes, bool) and pf_bytes > 0
        next_ok = bool(bytes_ok) and any(int(e.get("status", 0)) == 200 and not e.get("has_cookie") and not e.get("has_authorization") and int(e.get("response_bytes", -1)) == pf_bytes for e in masters)
        chk("vod-prefetchNext-master-manifest", bool(pf.get("ok")) and pfres.get("ok") is True and next_ok, {"error": pf.get("error"), "result": pfres, "return_ok": pfres.get("ok"), "return_bytes": pf_bytes, "ledger_bytes": sorted({int(e.get("response_bytes", -1)) for e in masters}), "next_master_requests": len(masters), "routes": _routes(pevents["media"]), "anonymous": all(not e.get("has_cookie") and not e.get("has_authorization") for e in masters)})
        pfs = pf.get("snapshot") or {}
        chk("vod-prefetchNext-no-preempt", pfs.get("itemId") == "vod-1" and not (pfs.get("main") or {}).get("paused") and (pfs.get("main") or {}).get("error") is None and _ct(pfs) >= _ct(before_pf) - 0.05, {"itemId": pfs.get("itemId"), "before": _ct(before_pf), "after": _ct(pfs), "paused": (pfs.get("main") or {}).get("paused")})
        _, pf_cont, pf_delta = _progress(page, "main", 0.12, 4.0)
        chk("vod-prefetchNext-playback-continues", pf_delta >= 0.1 and not (pf_cont.get("main") or {}).get("paused") and pf_cont.get("itemId") == "vod-1", {"delta": round(pf_delta, 3), "itemId": pf_cont.get("itemId")})
        evidence.append(f"点播预取：`await controller.prefetchNext()` 返回 ok={pfres.get('ok')}、bytes={pf_bytes}，与账本 `/vod-2.m3u8` 响应字节匹配={next_ok}；当前 `vod-1` 未抢占并继续 +{pf_delta:.2f}s")
        if not (bool(pf.get("ok")) and pfres.get("ok") is True and next_ok): gaps.append("vod-1 prefetchNext 返回 ok/bytes 与下一集主清单账本不一致或失败")

    seek = _call(page, "seek", [4.0], 6000)
    near = _mut(page, lambda s: s.get("itemId") == "vod-1" and abs(_ct(s) - 4.0) <= 1.3 and int((s.get("main") or {}).get("readyState") or 0) >= 2, 5.0)
    chk("vod-seek-position", bool(seek.get("ok")) and abs(_ct(near) - 4.0) <= 1.3, {"target": 4.0, "currentTime": _ct(near), "error": seek.get("error")})
    _, seek_cont, seek_delta = _progress(page, "main", 0.12, 4.0)
    chk("vod-seek-continues", seek_delta >= 0.1 and not (seek_cont.get("main") or {}).get("paused"), {"delta": round(seek_delta, 3), "currentTime": _ct(seek_cont)})
    base_music = _ct(seek_cont)

    from_music = _call(page, "play", ["music-1"], 17000); _, mprog, mdelta = _progress(page, "main", 0.16, 5.0); music_pos = _ct(mprog)
    chk("cross-audio-music-played", bool(from_music.get("ok")) and mdelta >= 0.13 and mprog.get("itemId") == "music-1", {"delta": round(mdelta, 3), "music_pos": music_pos})
    back_music = _call(page, "play", ["vod-1"], 18000); time.sleep(0.6); bsnap = _snap(page); resumed_music = _ct(bsnap)
    chk("vod-progress-not-polluted-by-music", bool(back_music.get("ok")) and bsnap.get("itemId") == "vod-1" and (base_music - 1.8) <= resumed_music <= (base_music + 3.2) and abs(resumed_music - music_pos) >= 2.0, {"vod_baseline": round(base_music, 3), "music_position": round(music_pos, 3), "vod_resumed": round(resumed_music, 3), "error": back_music.get("error")})
    _progress(page, "main", 0.12, 4.0)
    _call(page, "seek", [5.0], 6000); _mut(page, lambda s: s.get("itemId") == "vod-1" and abs(_ct(s) - 5.0) <= 1.3 and int((s.get("main") or {}).get("readyState") or 0) >= 2, 5.0)
    _, pre_radio, _ = _progress(page, "main", 0.12, 4.0); base_radio = _ct(pre_radio)
    from_radio = _call(page, "play", ["radio-1"], 17000); _, rprog, rdelta = _progress(page, "main", 0.16, 5.0); radio_pos = _ct(rprog)
    chk("cross-audio-radio-played", bool(from_radio.get("ok")) and rdelta >= 0.13 and rprog.get("itemId") == "radio-1", {"delta": round(rdelta, 3), "radio_pos": radio_pos})
    back_radio = _call(page, "play", ["vod-1"], 18000); time.sleep(0.6); brsnap = _snap(page); resumed_radio = _ct(brsnap)
    chk("vod-progress-not-polluted-by-radio", bool(back_radio.get("ok")) and brsnap.get("itemId") == "vod-1" and (base_radio - 1.8) <= resumed_radio <= (base_radio + 3.2) and abs(resumed_radio - radio_pos) >= 2.0, {"vod_baseline": round(base_radio, 3), "radio_position": round(radio_pos, 3), "vod_resumed": round(resumed_radio, 3), "error": back_radio.get("error")})
    _progress(page, "main", 0.12, 4.0)
    _call(page, "seek", [6.0], 6000); _mut(page, lambda s: s.get("itemId") == "vod-1" and abs(_ct(s) - 6.0) <= 1.3 and int((s.get("main") or {}).get("readyState") or 0) >= 2, 5.0)
    _, pre_stop, _ = _progress(page, "main", 0.12, 4.0); base_stop = _ct(pre_stop)
    stop = _call(page, "stop", [], 8000); quiet = _quiet(cluster)
    chk("vod-stop-quiescent", bool(stop.get("ok")) and (stop.get("snapshot") or {}).get("itemId") == "vod-1" and quiet == 0, {"new_media_requests": quiet})
    replay = _call(page, "play", ["vod-1"], 18000); time.sleep(0.6); repsnap = _snap(page); resumed_stop = _ct(repsnap)
    chk("vod-resume-after-stop", bool(replay.get("ok")) and repsnap.get("itemId") == "vod-1" and (base_stop - 1.8) <= resumed_stop <= (base_stop + 3.2), {"vod_baseline": round(base_stop, 3), "vod_resumed": round(resumed_stop, 3), "error": replay.get("error")})
    _, replay_cont, replay_delta = _progress(page, "main", 0.12, 4.0)
    chk("vod-resume-continues", replay_delta >= 0.1 and not (replay_cont.get("main") or {}).get("paused"), {"delta": round(replay_delta, 3)})
    _call(page, "stop", [], 8000)
    evidence.append(f"点播：seek 4s 后继续 +{seek_delta:.2f}s；跨音乐/广播切回续播 {resumed_music:.2f}s / {resumed_radio:.2f}s（基线 {base_music:.2f}s / {base_radio:.2f}s）；stop 后重播续播 {resumed_stop:.2f}s（基线 {base_stop:.2f}s）")
    _scenario(scenarios, "vod-prefetch-seek-and-cross-audio", checks, {"routes": routes, "music_pos": music_pos, "radio_pos": radio_pos})

def _audio_flow(page: Any, cluster: Any, scenarios: list[dict[str, Any]], evidence: list[str]) -> None:
    checks: list[dict[str, Any]] = []; chk = lambda n, ok, d=None: qa_mod._check(checks, n, ok, d)
    mount = _mount(page, ENABLED, fresh=False)
    chk("audio-cold-context-mount", mount.get("ok") is True and mount.get("enabledChannels") == ENABLED, {"enabled": mount.get("enabledChannels"), "error": mount.get("error")})
    marks = _marks(cluster)
    _, _, mdelta = _play_progress(page, checks, "music-1", "/music-1.wav", minimum=0.16, prog_timeout=5.0)
    paused = _call(page, "pause", [], 6000); psnap = paused.get("snapshot") or {}; ptime = _ct(psnap); time.sleep(0.45); pnow = _ct(_snap(page))
    chk("music-pause", bool(paused.get("ok")) and (psnap.get("main") or {}).get("paused") is True and abs(pnow - ptime) <= 0.08, {"paused": (psnap.get("main") or {}).get("paused"), "pause_delta": round(pnow - ptime, 3), "error": paused.get("error")})
    resumed = _call(page, "resume", [], 8000); _, rprog, rdelta = _progress(page, "main", 0.14, 5.0)
    chk("music-resume", bool(resumed.get("ok")) and rdelta >= 0.11 and not (rprog.get("main") or {}).get("paused") and rprog.get("itemId") == "music-1", {"delta": round(rdelta, 3), "paused": (rprog.get("main") or {}).get("paused"), "error": resumed.get("error")})
    _call(page, "stop", [], 6000); _quiet(cluster); mevents = _delta(cluster, marks); mroutes = _routes(mevents["media"])
    chk("music-progressive-route", int(mroutes.get("media_music", 0)) >= 1 and _match(mevents["media"], route="media_music", item_id="music-1", path="/music-1.wav", status=(200, 206)), {"routes": mroutes})
    rmarks = _marks(cluster)
    _, _, r1delta = _play_progress(page, checks, "radio-1", "/radio-1.wav", minimum=0.16, prog_timeout=5.0)
    _, _, r2delta = _play_progress(page, checks, "radio-2", "/radio-2.wav", minimum=0.16, prog_timeout=5.0)
    revents = _delta(cluster, rmarks); rroutes = _routes(revents["media"])
    chk("radio-1-and-radio-2-routes", _match(revents["media"], route="media_radio", item_id="radio-1", path="/radio-1.wav", status=(200, 206)) and _match(revents["media"], route="media_radio", item_id="radio-2", path="/radio-2.wav", status=(200, 206)), {"routes": rroutes})
    _call(page, "stop", [], 6000); quiet = _quiet(cluster)
    chk("audio-stop-quiescent", quiet == 0, {"new_media_requests": quiet})
    evidence.append(f"音乐/电台：`music-1` +{mdelta:.2f}s，暂停位移 {pnow - ptime:.2f}s，resume +{rdelta:.2f}s；`radio-1 -> radio-2` 分别 +{r1delta:.2f}s/+{r2delta:.2f}s，停止后新请求 {quiet}")
    _scenario(scenarios, "music-pause-resume-radio-switch", checks, {"music_routes": mroutes, "radio_routes": rroutes})

def _disabled_flow(page: Any, cluster: Any, scenarios: list[dict[str, Any]], evidence: list[str]) -> None:
    checks: list[dict[str, Any]] = []; chk = lambda n, ok, d=None: qa_mod._check(checks, n, ok, d)
    subset = _mount(page, ["vod"], fresh=True)
    chk("subset-enabled-list", subset.get("ok") is True and subset.get("enabledChannels") == ["vod"], {"enabled": subset.get("enabledChannels")})
    marks = _marks(cluster); codes = {i: ((_call(page, "play", [i], 4000).get("error") or {}).get("code")) for i in ("live-1", "music-1", "radio-1")}
    chk("disabled-channels-rejected-client", all(c == "channel_disabled" for c in codes.values()), {"codes": codes})
    allowed = _call(page, "play", ["vod-1"], 18000)
    chk("subset-vod-allowed", bool(allowed.get("ok")) and (allowed.get("snapshot") or {}).get("itemId") == "vod-1", {"error": allowed.get("error")})
    _call(page, "stop", [], 6000); devents = _delta(cluster, marks)
    chk("disabled-channel-no-fallback", not devents["trap"] and not _routes(devents["site"]).get("proxy_trap"), {"site_routes": _routes(devents["site"])})
    default = _mount(page, None, fresh=True)
    chk("default-enabled-list-empty", default.get("ok") is True and default.get("enabledChannels") == [], {"enabled": default.get("enabledChannels")})
    dmarks = _marks(cluster); dcodes = {i: ((_call(page, "play", [i], 4000).get("error") or {}).get("code")) for i in ("live-1", "vod-1", "music-1", "radio-1")}
    chk("default-off-rejects-all-four-channels", all(c == "channel_disabled" for c in dcodes.values()), {"codes": dcodes})
    no_net = _delta(cluster, dmarks)
    chk("default-off-no-network-on-reject", not no_net["trap"] and not _routes(no_net["site"]).get("proxy_trap") and not [e for e in no_net["media"] if e.get("item_id") in {"live-1", "vod-1", "music-1", "radio-1"}], {"media_routes": _routes(no_net["media"])})
    lmarks = _marks(cluster)
    _, _, adelta = _play_progress(page, checks, "audio", "/tone.wav", minimum=0.14, prog_timeout=5.0)
    _, _, vdelta = _play_progress(page, checks, "video", "blob", timeout=18000, minimum=0.14)
    _call(page, "stop", [], 6000); _quiet(cluster); levents = _delta(cluster, lmarks); lroutes = _routes(levents["media"])
    chk("legacy-media-routes", int(lroutes.get("media_audio", 0)) >= 1 and int(lroutes.get("media_master", 0)) >= 1, {"routes": lroutes})
    evidence.append(f"禁用与兼容：默认空列表 4 频道均 `channel_disabled`；子集 `['vod']` 拒绝 live/music/radio 且允许 vod；原 `audio` +{adelta:.2f}s / `video` +{vdelta:.2f}s 保持可用")
    _scenario(scenarios, "disabled-rejection-and-legacy", checks, {"default_codes": dcodes, "legacy_routes": lroutes})

def _write_results(root: Path, report: dict[str, Any]) -> None:
    gaps = list(dict.fromkeys(str(g) for g in (report.get("gaps") or [])))
    status_cn = {"pass": "通过", "pass_with_gaps": "通过（有缺口）", "fail": "失败", "blocked": "阻塞"}.get(str(report.get("status")), str(report.get("status")))
    browser, stats = report.get("browser") or {}, report.get("stats") or {}
    lines = ["# MyTV 0.17.1 四频道直连试点联调结果", "", f"- 结论：**{status_cn}**（`{report.get('status')}`）", f"- 生成时间（UTC）：`{report.get('generated_at')}`", f"- 代码状态：分支 `{report.get('git', {}).get('branch') or 'unknown'}`，HEAD `{report.get('git', {}).get('commit') or 'unknown'}`；未提交、未推送、未部署", f"- 浏览器：{browser.get('name') or 'Chrome'} {browser.get('version') or 'unknown'}，无头模式；仅本机回环临时 HTTPS", f"- Node 环境：`MYTV_PILOT_CHANNELS={NODE_ENV['MYTV_PILOT_CHANNELS']}`，`MYTV_PILOT_MAX_CONCURRENT={NODE_ENV['MYTV_PILOT_MAX_CONCURRENT']}`", "- 范围：仅合成媒体与本地隔离进程；未改生产入口、默认行为、真实来源或敏感数据", ""]
    sc = report.get("media_self_check") or {}
    if sc: lines += ["## 媒体夹具自检", "", f"- 结果：{'通过' if sc.get('ok') else '失败'}；检查数：{sc.get('checks_total', 0)}，失败：{sc.get('checks_failed', 0)}", ""]
    lines += ["## 联调检查", "", "| 场景 | 检查 | 结果 |", "| --- | --- | --- |"]
    for scenario in report.get("scenarios") or []:
        for check in scenario.get("checks") or []:
            status = "PASS" if check.get("ok") else "FAIL"
            if check.get("ok") and check.get("status") == "unknown": status = "UNKNOWN"
            lines.append(f"| `{scenario.get('id')}` | `{check.get('name')}` | {status} |")
    lines += ["", "## 关键证据", ""] + ([f"- {item}" for item in (report.get("evidence") or [])] or ["- 无"])
    lines += ["", "## 统计与隔离汇总", "", f"- 检查总数：{stats.get('checks_total', 0)}；通过：{stats.get('checks_passed', 0)}；失败：{stats.get('checks_failed', 0)}；未知：{stats.get('checks_unknown', 0)}", f"- 匿名媒体：媒体账本请求 {stats.get('media_requests', 0)}，Cookie={stats.get('media_cookie', 0)}，Authorization={stats.get('media_auth', 0)}；CORS 违规={stats.get('cors_violations', 0)}", f"- 零代理/陷阱：站点代理陷阱命中={stats.get('proxy_hits', 0)}；禁止陷阱命中={stats.get('trap_hits', 0)}；浏览器外部 Origin 请求={stats.get('external_requests', 0)}", f"- Node 控制面出站计数：{stats.get('node_outbound')}", "", "## 缺口与未验证项", ""] + ([f"- {gap}" for gap in gaps] or ["- 无"])
    (root / "scripts/direct-pilot/CHANNEL_RESULTS.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

def _early(root: Path, report: dict[str, Any], args: argparse.Namespace, message: str, code: int = 1) -> tuple[int, dict[str, Any]]:
    report["gaps"].append(message); report["status"], report["ok"] = "fail", False
    if args.results: _write_results(root, report)
    return code, report

def run_channels_qa(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    root = Path(__file__).resolve().parents[2]
    report: dict[str, Any] = {"version": "0.17.1-direct-pilot-channel-qa", "generated_at": qa_mod._now_iso(), "status": "blocked", "ok": False, "git": {"branch": qa_mod._git_value(root, ["branch", "--show-current"]), "commit": qa_mod._git_value(root, ["rev-parse", "--short", "HEAD"])}, "dependencies": {}, "browser": {}, "media_self_check": {}, "scenarios": [], "evidence": [], "gaps": [], "stats": {}}
    gaps: list[str] = report["gaps"]; ready, missing = _wait_required(root, args.wait_deps)
    report["dependencies"] = {"required": list(CHANNEL_DEPS), "missing": missing, "ready": ready}
    if not ready: return _early(root, report, args, "缺少并行依赖：" + ", ".join(missing), 2)
    cluster, backend = media_mod.PilotCluster(root, keep_temp=args.keep_temp), None
    boundary = ["仅验证本机临时回环 HTTPS 与真实 Chrome 无头合成播放，不代表 Safari/iOS、Android Chrome、PWA 独立窗口或真实来源验收。", "radio-1/radio-2 复用有限 12 秒合成 WAV，仅验证 progressive HTML-media、Range/CORS 与切台，不代表无限广播流。", "未执行提交、推送、合并、部署或生产入口切换；生产环境零媒体流量仍需现场监测证据。"]
    try:
        try:
            cluster.prepare().start(); selfcheck = media_mod.run_media_self_check(cluster)
            failed_self = [c.get("name") for c in selfcheck.get("checks") or [] if not c.get("ok")]
            report["media_self_check"] = {"ok": bool(selfcheck.get("ok")), "checks_total": len(selfcheck.get("checks") or []), "checks_failed": len(failed_self), "failed": failed_self}
            if not selfcheck.get("ok"): return _early(root, report, args, "媒体夹具自检失败：" + ", ".join(str(x) for x in failed_self))
            cluster.reset_ledgers()
        except Exception as error:
            return _early(root, report, args, "媒体夹具或自检异常：" + qa_mod._make_sanitizer(cluster, None)(f"{type(error).__name__}: {error}"))
        backend = _start_backend(root, cluster.media_origin, args.node_timeout)
        try: cluster.configure_node(backend.port, backend.csrf)
        except Exception as error: return _early(root, report, args, "Node 控制面启动失败：" + qa_mod._make_sanitizer(cluster, backend)(f"{type(error).__name__}: {error}"))
        sanitize = qa_mod._make_sanitizer(cluster, backend); node_before = backend.fetch_counts()
        if node_before.get("status") != "known": gaps.append("Node outbound counts unknown: " + str(node_before.get("reason") or "unavailable"))
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as error:
            return _early(root, report, args, "缺少 Python Playwright：" + type(error).__name__)
        scenarios, evidence = [], report["evidence"]
        with sync_playwright() as playwright:
            browser = context = audio_context = None; browser_summary: dict[str, Any] = {}; audio_summary: dict[str, Any] = {}
            try:
                browser, report["browser"] = qa_mod._launch_browser(playwright)
                context = browser.new_context(ignore_https_errors=True, service_workers="block", viewport={"width": 1100, "height": 900})
                qa_mod._install_csp_observer(context, cluster); report["cookie_policy"] = qa_mod._install_browser_cookie(context, cluster, backend.cookie)
                tracker = qa_mod.BrowserTracker(cluster, sanitize); page, _ = qa_mod._open_pilot_page(context, cluster, tracker, sanitize)
                try:
                    _live_flow(page, cluster, scenarios, evidence); _vod_flow(page, cluster, scenarios, evidence, gaps); _disabled_flow(page, cluster, scenarios, evidence)
                finally:
                    try: page.close()
                    except Exception: pass
                browser_summary = tracker.summary(); context.close(); context = None
                audio_context = browser.new_context(ignore_https_errors=True, service_workers="block", viewport={"width": 1100, "height": 900})
                qa_mod._install_csp_observer(audio_context, cluster); audio_cookie = qa_mod._install_browser_cookie(audio_context, cluster, backend.cookie)
                if any(audio_cookie.get(k) for k in ("sent_to_media_audio", "sent_to_media_hls", "sent_to_trap")): gaps.append("音频冷上下文 Cookie Path=/api/ 隔离自检发现非预期发送")
                audio_tracker = qa_mod.BrowserTracker(cluster, sanitize); audio_page, _ = qa_mod._open_pilot_page(audio_context, cluster, audio_tracker, sanitize)
                try:
                    _audio_flow(audio_page, cluster, scenarios, evidence)
                finally:
                    try: audio_page.close()
                    except Exception: pass
                audio_summary = audio_tracker.summary(); audio_iso: list[dict[str, Any]] = []
                qa_mod._add_browser_checks(audio_iso, audio_summary)
                qa_mod._check(audio_iso, "audio-cold-context-exact-routes", int(audio_summary.get("media_requests", 0)) >= 3 and int(audio_summary.get("media_requests_with_cookie", 0)) == 0 and int(audio_summary.get("media_requests_with_authorization", 0)) == 0, {"media_requests": int(audio_summary.get("media_requests", 0)), "media_cors": audio_summary.get("media_cors")})
                _scenario(scenarios, "audio-cold-context-isolation", audio_iso, {"browser": audio_summary})
            except Exception as error:
                gaps.append("浏览器联调异常：" + sanitize(f"{type(error).__name__}: {error}")); report["status"], report["ok"] = "fail", False
            finally:
                for item in (context, audio_context, browser):
                    if item is not None:
                        try: item.close()
                        except Exception: pass
        final_counts = backend.fetch_counts(); counts = qa_mod._counts_delta(node_before, final_counts)
        site_events, media_events, trap_events = cluster.ledger_snapshot("site"), cluster.ledger_snapshot("media"), cluster.ledger_snapshot("trap")
        media_summary, site_summary, trap_summary = media_mod.summarize_events(media_events), media_mod.summarize_events(site_events), media_mod.summarize_events(trap_events)
        gchecks: list[dict[str, Any]] = []
        qa_mod._add_media_ledger_checks(gchecks, media_summary); api_paths = qa_mod._add_site_ledger_checks(gchecks, site_events)
        qa_mod._add_trap_check(gchecks, trap_events); qa_mod._add_browser_checks(gchecks, browser_summary); qa_mod._add_node_count_check(gchecks, counts, gaps)
        qa_mod._check(gchecks, "node-outbound-known-zero", counts.get("status") == "known" and int(counts.get("delta", 1)) == 0 and int(counts.get("after", 1)) == 0, counts)
        all_routes = _routes(media_events)
        qa_mod._check(gchecks, "channel-routes-all-observed", {"media_live", "media_live_variant", "media_vod", "media_variant", "media_segment", "media_key", "media_music", "media_radio", "media_audio", "media_master"}.issubset(set(all_routes)), {"routes": all_routes})
        qa_mod._check(gchecks, "control-api-plan-and-stop-seen", api_paths.get("plans", 0) >= 5 and api_paths.get("stop", 0) >= 1, {"api_paths": api_paths})
        _scenario(scenarios, "global-isolation-and-egress", gchecks, {"media": media_summary, "site": site_summary, "trap": trap_summary, "browser": browser_summary, "api_paths": api_paths, "node_outbound_counts": counts})
        total = sum(len(s.get("checks") or []) for s in scenarios); passed = sum(1 for s in scenarios for c in s.get("checks") or [] if c.get("ok")); failed = total - passed
        unknown = sum(1 for s in scenarios for c in s.get("checks") or [] if c.get("ok") and c.get("status") == "unknown")
        report["scenarios"], report["aggregate"] = scenarios, {"checks_total": total, "checks_passed": passed, "checks_failed": failed, "checks_unknown": unknown}
        report["stats"] = {"checks_total": total, "checks_passed": passed, "checks_failed": failed, "checks_unknown": unknown, "media_requests": int(media_summary.get("requests", 0)), "media_cookie": int(media_summary.get("requests_with_cookie", 0)), "media_auth": int(media_summary.get("requests_with_authorization", 0)), "cors_violations": int(media_summary.get("cors_missing_for_site_origin", 0)) + int((media_summary.get("routes") or {}).get("media_origin_rejected", 0)), "proxy_hits": int((site_summary.get("routes") or {}).get("proxy_trap", 0)), "trap_hits": int(trap_summary.get("requests", 0)), "external_requests": int((browser_summary or {}).get("external_requests", 0)), "node_outbound": counts}
        report["ok"] = failed == 0 and unknown == 0 and final_counts.get("status") == "known" and int(final_counts.get("attempts", 0)) == 0
        report["status"] = "pass" if report["ok"] else "fail"
        for gap in boundary:
            if gap not in gaps: gaps.append(gap)
        if report.get("cookie_policy") and any(report["cookie_policy"].get(k) for k in ("sent_to_media_audio", "sent_to_media_hls", "sent_to_trap")): gaps.append("Cookie Path=/api/ 隔离自检发现非预期发送")
    finally:
        if backend is not None: backend.stop()
        cluster.stop()
    if args.results: _write_results(root, report)
    return (0 if report.get("ok") else 1), report

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.1 isolated direct-pilot four-channel QA")
    parser.add_argument("--wait-deps", type=float, default=0.0, help="seconds to wait for parallel dependencies")
    parser.add_argument("--node-timeout", type=float, default=45.0, help="seconds to wait for Node first-line JSON")
    parser.add_argument("--keep-temp", action="store_true", help="keep temporary cert/media directory")
    parser.add_argument("--results", action="store_true", default=True, help="write scripts/direct-pilot/CHANNEL_RESULTS.md")
    parser.add_argument("--no-results", dest="results", action="store_false", help="do not write CHANNEL_RESULTS.md")
    args = parser.parse_args(argv); code, report = run_channels_qa(args)
    print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True)); return code

if __name__ == "__main__":
    raise SystemExit(main())
