#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { release as osRelease, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const SCRIPT_VERSION = "0.14.0";
const DEFAULT_DURATION_SEC = 30;
const PCM_RATE = 16000;
const PCM_CHANNELS = 1;
const PCM_BITS = 16;
const PCM_BYTES_PER_SEC = (PCM_RATE * PCM_CHANNELS * PCM_BITS) / 8;
const STALL_THRESHOLD_MS = 3000;
const API_MIRRORS = [
  "https://at1.api.radio-browser.info",
  "https://de1.api.radio-browser.info",
  "https://fi1.api.radio-browser.info",
];
const USER_AGENT = "mytv-audio-source-sampling/0.14";

const REGION_QUERIES = [
  { region: "CN", query: "main", limit: 40, params: { countrycode: "CN" } },
  { region: "CN", query: "traffic", limit: 10, params: { countrycode: "CN", tag: "traffic" } },
  { region: "HK", query: "main", limit: 40, params: { countrycode: "HK" } },
  { region: "HK", query: "traffic", limit: 10, params: { countrycode: "HK", tag: "traffic" } },
  { region: "TW", query: "main", limit: 40, params: { countrycode: "TW" } },
  { region: "TW", query: "traffic", limit: 10, params: { countrycode: "TW", tag: "traffic" } },
  { region: "US", query: "main", limit: 25, params: { countrycode: "US" } },
  { region: "US", query: "traffic", limit: 10, params: { countrycode: "US", tag: "traffic" } },
  { region: "GB", query: "main", limit: 25, params: { countrycode: "GB" } },
  { region: "GB", query: "traffic", limit: 10, params: { countrycode: "GB", tag: "traffic" } },
];

const LIVE_SAMPLE_SPECS = [
  { slot: "CN-01", group: "大陆", scope: ["CN"], category: "新闻", name: "国际新闻", codec: "MP3", hls: 0 },
  { slot: "CN-02", group: "大陆", scope: ["CN"], category: "音乐", name: "怀集音乐之声(AAC)", hls: 1 },
  { slot: "CN-03", group: "大陆", scope: ["CN"], category: "交通", name: "广东交通之声", codec: "MP3", hls: 0 },
  { slot: "HK-01", group: "香港", scope: ["HK"], category: "新闻", name: "RTHK Radio 1", codec: "MP3", hls: 0 },
  { slot: "HK-02", group: "香港", scope: ["HK"], category: "新闻", name: "香港普通话台", codec: "AAC", hls: 1 },
  { slot: "HK-03", group: "香港", scope: ["HK"], category: "音乐", name: "香港电台第二台", codec: "MP3", hls: 0 },
  { slot: "TW-01", group: "台湾", scope: ["TW"], category: "新闻", name: "中廣新聞網", codec: "AAC", hls: 0 },
  { slot: "TW-02", group: "台湾", scope: ["TW"], category: "音乐", name: "中廣流行網", codec: "AAC", hls: 0 },
  { slot: "TW-03", group: "台湾", scope: ["TW"], category: "交通", name: "警察廣播電台 - 台北台", codec: "AAC", hls: 1 },
  { slot: "OS-01", group: "海外", scope: ["US"], category: "新闻", name: "NPR 24 Hour Program Stream", codec: "MP3", hls: 0 },
  { slot: "OS-02", group: "海外", scope: ["US"], category: "音乐", name: "Radio Paradise Main Mix (EU) 320k AAC", codec: "AAC", hls: 0 },
  { slot: "OS-03", group: "海外", scope: ["GB"], category: "新闻", name: "BBC Radio 5 Live (128k)", hls: 1 },
];

function parseArgs(argv) {
  const options = {
    mode: "all",
    durationSec: DEFAULT_DURATION_SEC,
    out: null,
    printJson: false,
    apiDelayMs: 700,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") options.mode = argv[++i] || "";
    else if (arg === "--duration") options.durationSec = Number(argv[++i]);
    else if (arg === "--out") options.out = argv[++i] || null;
    else if (arg === "--print-json") options.printJson = true;
    else if (arg === "--api-delay-ms") options.apiDelayMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!["all", "controls", "live"].includes(options.mode)) {
    throw new Error("--mode must be all, controls, or live");
  }
  if (!Number.isFinite(options.durationSec) || options.durationSec < 4 || options.durationSec > 120) {
    throw new Error("--duration must be between 4 and 120 seconds");
  }
  if (!Number.isFinite(options.apiDelayMs) || options.apiDelayMs < 0) {
    throw new Error("--api-delay-ms must be a non-negative number");
  }
  return options;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeText(value, maxLength = 96) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function redactedId(seed) {
  return `rb-${createHash("sha256").update(seed).digest("hex").slice(0, 10)}`;
}

function normalizeName(value) {
  return safeText(value, 160).normalize("NFKC").toLowerCase().replace(/[\s_\-–—]+/g, "");
}

function schemeOf(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol.replace(/:$/, "").toLowerCase();
  } catch {
    return "invalid";
  }
}

function isHlsLike(rawUrl, sniff) {
  if (sniff === "hls_manifest") return true;
  try {
    return new URL(rawUrl).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

function sniffBody(buffer) {
  if (!buffer || buffer.length === 0) return "empty";
  const text = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("latin1");
  if (text.includes("#EXTM3U")) return "hls_manifest";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WAVE") return "audio_wav";
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "OggS") return "audio_ogg";
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "fLaC") return "audio_flac";
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString("ascii") === "ID3") return "audio_mpeg_id3";
  if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    const layer = (buffer[1] >> 1) & 0x03;
    if (layer === 1) return "audio_mpeg_layer3";
    if (layer === 0) return "audio_aac_adts";
    return "audio_mpeg_frame";
  }
  if (/^\s*<!doctype html|^\s*<html/i.test(text)) return "html";
  return "binary_unknown";
}

function classifyNetError(error) {
  const code = String(error?.code || "");
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return "dns";
  if (/CERT|SSL|TLS|SELF_SIGNED/.test(code) || /certificate|tls|ssl/i.test(String(error?.message || ""))) return "tls";
  if (/TIMEOUT/i.test(code) || /timed out|timeout/i.test(String(error?.message || ""))) return "connect_timeout";
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE/.test(code)) return "connect";
  return "network";
}

function probeHttp(rawUrl, { timeoutMs = 12000, maxRedirects = 5 } = {}) {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    let redirects = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve({
        ok: Boolean(value.ok),
        stage: value.stage || null,
        status: value.status ?? null,
        scheme: value.scheme || schemeOf(rawUrl),
        redirects,
        ttfbMs: value.firstByteAt == null ? null : Math.round(value.firstByteAt - startedAt),
        contentType: value.contentType || "",
        sniff: value.sniff || "empty",
        bytesRead: value.bytesRead || 0,
      });
    };

    const attempt = (currentUrl) => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return finish({ ok: false, stage: "invalid_url" });
      }
      if (!["http:", "https:"].includes(parsed.protocol)) {
        return finish({ ok: false, stage: "unsupported_scheme", scheme: parsed.protocol.replace(":", "") });
      }
      const transport = parsed.protocol === "https:" ? https : http;
      let localSettled = false;
      let responseObject = null;
      const localFinish = (value, destroy = true) => {
        if (localSettled) return;
        localSettled = true;
        if (destroy) {
          try { responseObject?.destroy(); } catch {}
          try { request?.destroy(); } catch {}
        }
        finish(value);
      };
      let request;
      try {
        request = transport.request(parsed, {
          method: "GET",
          headers: {
            "User-Agent": USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Icy-MetaData": "1",
            "Connection": "close",
          },
        }, (response) => {
          responseObject = response;
          const status = response.statusCode || 0;
          const location = response.headers.location;
          if (status >= 300 && status < 400 && location) {
            if (redirects >= maxRedirects) {
              response.resume();
              return localFinish({ ok: false, stage: "redirect_limit", status, scheme: parsed.protocol.slice(0, -1) });
            }
            redirects += 1;
            const nextUrl = new URL(location, parsed).toString();
            response.resume();
            localSettled = true;
            try { request.destroy(); } catch {}
            attempt(nextUrl);
            return;
          }
          const contentType = safeText(String(response.headers["content-type"] || "").split(";")[0], 80).toLowerCase();
          const chunks = [];
          let bytesRead = 0;
          let firstByteAt = null;
          response.on("data", (chunk) => {
            if (firstByteAt == null) firstByteAt = performance.now();
            const before = bytesRead;
            bytesRead += chunk.length;
            if (before < 8192) chunks.push(chunk.subarray(0, Math.min(chunk.length, 8192 - before)));
            const combined = Buffer.concat(chunks);
            const sniff = sniffBody(combined);
            if (sniff !== "binary_unknown" || bytesRead >= 4096) {
              localFinish({
                ok: true,
                stage: null,
                status,
                scheme: parsed.protocol.slice(0, -1),
                firstByteAt,
                contentType,
                sniff,
                bytesRead,
              });
            }
          });
          response.on("end", () => {
            const combined = Buffer.concat(chunks);
            const sniff = sniffBody(combined);
            const ok = status >= 200 && status < 300;
            localFinish({
              ok,
              stage: ok ? null : "http_status",
              status,
              scheme: parsed.protocol.slice(0, -1),
              firstByteAt,
              contentType,
              sniff,
              bytesRead,
            }, false);
          });
          response.on("error", (error) => {
            localFinish({
              ok: false,
              stage: firstByteAt == null ? classifyNetError(error) : "body_timeout",
              status,
              scheme: parsed.protocol.slice(0, -1),
              firstByteAt,
              contentType,
              sniff: sniffBody(Buffer.concat(chunks)),
              bytesRead,
            });
          });
        });
      } catch (error) {
        return finish({ ok: false, stage: classifyNetError(error), scheme: parsed.protocol.slice(0, -1) });
      }
      const remaining = Math.max(1, timeoutMs - (performance.now() - startedAt));
      request.setTimeout(remaining, () => {
        const status = responseObject?.statusCode;
        const err = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        request.destroy(err);
        localFinish({
          ok: false,
          stage: status ? "body_timeout" : "connect_timeout",
          status: status || null,
          scheme: parsed.protocol.slice(0, -1),
        });
      });
      request.on("error", (error) => {
        if (localSettled || settled) return;
        localFinish({ ok: false, stage: classifyNetError(error), scheme: parsed.protocol.slice(0, -1) });
      });
      request.end();
    };

    attempt(rawUrl);
  });
}

function classifyAudioFailure(stderr, timedOut) {
  if (/HTTP error 4\d\d/i.test(stderr)) return "hls_or_stream_http_4xx";
  if (/HTTP error 5\d\d/i.test(stderr)) return "hls_or_stream_http_5xx";
  if (/invalid data found|could not find codec parameters|error while decoding/i.test(stderr)) return "container_or_decode";
  if (/error opening input/i.test(stderr)) return "input_open";
  if (/connection timed out|operation timed out|etimedout/i.test(stderr) || timedOut) return "first_audio_timeout";
  return "no_pcm_output";
}

function probeAudio(rawUrl, { durationSec = DEFAULT_DURATION_SEC, ffmpegPath = "ffmpeg" } = {}) {
  const started = performance.now();
  return new Promise((resolve) => {
    const args = [
      "-hide_banner",
      "-nostdin",
      "-loglevel", "info",
      "-rw_timeout", String(Math.min(15000000, Math.max(8000000, durationSec * 300000))),
      "-readrate", "1",
      "-i", rawUrl,
      "-vn",
      "-map", "0:a:0",
      "-ac", String(PCM_CHANNELS),
      "-ar", String(PCM_RATE),
      "-t", String(durationSec),
      "-f", "s16le",
      "-flush_packets", "1",
      "pipe:1",
    ];
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let totalBytes = 0;
    let firstAt = null;
    let lastAt = null;
    let lastChunkAt = null;
    let maxGapMs = 0;
    let capturedStderr = "";
    let measuredCodec = null;
    let timedOut = false;
    let finalized = false;
    const hardTimeoutMs = Math.round(durationSec * 1000 + 20000);
    const hardTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, hardTimeoutMs);

    child.stdout.on("data", (chunk) => {
      const now = performance.now();
      if (firstAt == null) firstAt = now;
      if (lastChunkAt != null) maxGapMs = Math.max(maxGapMs, now - lastChunkAt);
      lastChunkAt = now;
      lastAt = now;
      totalBytes += chunk.length;
    });

    child.stderr.on("data", (chunk) => {
      capturedStderr += chunk.toString("utf8");
      if (capturedStderr.length > 48000) capturedStderr = capturedStderr.slice(-24000);
      if (!measuredCodec) {
        const match = capturedStderr.match(/Stream #0:\d+(?:\[[^\]]+\])?(?:\([^)]*\))?: Audio:\s*([A-Za-z0-9_+\-]+)/i);
        if (match) measuredCodec = match[1].toLowerCase();
      }
    });

    const finalize = (spawnError, exitCode = null, signal = null) => {
      if (finalized) return;
      finalized = true;
      clearTimeout(hardTimer);
      const decodedSec = totalBytes / PCM_BYTES_PER_SEC;
      const firstAudioMs = firstAt == null ? null : Math.round(firstAt - started);
      const wallSpanMs = firstAt == null || lastAt == null ? 0 : Math.round(lastAt - firstAt);
      const minDecodedSec = Math.max(1, durationSec - 1.0);
      const minWallSpanMs = Math.max(1000, Math.round(durationSec * 1000 - 2500));
      const failedBeforeAudio = firstAt == null;
      const sustained = !failedBeforeAudio &&
        decodedSec >= minDecodedSec &&
        wallSpanMs >= minWallSpanMs &&
        maxGapMs <= STALL_THRESHOLD_MS;
      const failureDetail = spawnError
        ? "ffmpeg_spawn_failed"
        : failedBeforeAudio
          ? classifyAudioFailure(capturedStderr, timedOut)
          : sustained
            ? null
            : "progress_or_stall_threshold";
      resolve({
        success: sustained,
        measuredCodec,
        firstAudioMs,
        decodedSec: Number(decodedSec.toFixed(2)),
        wallSpanMs,
        maxGapMs: Math.round(maxGapMs),
        pcmBytes: totalBytes,
        timedOut,
        exitCode,
        signal,
        failureDetail,
      });
    };

    child.on("error", (error) => finalize(error));
    child.on("close", (code, signal) => finalize(null, code, signal));
  });
}

function resolveCandidate(spec, pools) {
  const candidates = spec.scope.flatMap((region) => pools.get(region) || []);
  const byName = candidates.filter((candidate) => normalizeName(candidate.name) === normalizeName(spec.name));
  const matchingCodec = byName.filter((candidate) => {
    if (spec.codec && String(candidate.codec || "").toUpperCase() !== spec.codec) return false;
    if (spec.hls != null && Number(candidate.hls) !== spec.hls) return false;
    return true;
  });
  if (matchingCodec.length > 0) return matchingCodec[0];
  if (byName.length > 0) return byName[0];
  return null;
}

async function probeCandidate(candidate, { durationSec, ffmpegPath = "ffmpeg" }) {
  const transportScheme = schemeOf(candidate.url);
  const httpResult = await probeHttp(candidate.url);
  const hls = Boolean(Number(candidate.hls)) || isHlsLike(candidate.url, httpResult.sniff);
  const protocol = `${(httpResult.scheme || transportScheme || "unknown").toUpperCase()}${hls ? "/HLS" : "/direct"}`;
  const canAttemptAudio = httpResult.status != null
    ? httpResult.status >= 200 && httpResult.status < 300
    : httpResult.stage === "body_timeout";

  let audio = null;
  if (canAttemptAudio) {
    audio = await probeAudio(candidate.url, { durationSec, ffmpegPath });
  }

  let verdict = "failed";
  let failureStage = null;
  if (audio?.success) {
    verdict = "success";
  } else if (httpResult.status != null && (httpResult.status < 200 || httpResult.status >= 300)) {
    failureStage = "http_status";
  } else if (!audio) {
    failureStage = `http_${httpResult.stage || "error"}`;
  } else if (audio.firstAudioMs == null) {
    failureStage = "first_audio";
  } else {
    failureStage = "sustained_30s";
  }

  return {
    slot: candidate.slot,
    group: candidate.group,
    category: candidate.category,
    source: candidate.source,
    name: safeText(candidate.name, 80),
    redactedId: candidate.redactedId,
    metadataCodec: safeText(candidate.codec || "UNKNOWN", 24).toUpperCase(),
    measuredCodec: audio?.measuredCodec || null,
    protocol,
    hls,
    metadataBitrateKbps: Number(candidate.bitrate) || null,
    httpStatus: httpResult.status,
    httpStage: httpResult.stage || "ok",
    ttfbMs: httpResult.ttfbMs,
    firstByteSniff: httpResult.sniff,
    contentType: httpResult.contentType || null,
    firstAudioMs: audio?.firstAudioMs ?? null,
    decodedSec: audio?.decodedSec ?? 0,
    wallSpanMs: audio?.wallSpanMs ?? 0,
    maxGapMs: audio?.maxGapMs ?? null,
    sustained30s: Boolean(audio?.success),
    verdict,
    failureStage,
    failureDetail: audio?.failureDetail || null,
  };
}

function makeUntested(candidate, reason) {
  return {
    slot: candidate.slot,
    group: candidate.group,
    category: candidate.category,
    source: candidate.source,
    name: safeText(candidate.name, 80),
    redactedId: candidate.redactedId,
    metadataCodec: safeText(candidate.codec || "UNKNOWN", 24).toUpperCase(),
    measuredCodec: null,
    protocol: schemeOf(candidate.url).toUpperCase() || "UNKNOWN",
    hls: Boolean(Number(candidate.hls)),
    metadataBitrateKbps: Number(candidate.bitrate) || null,
    httpStatus: null,
    httpStage: "not_tested",
    ttfbMs: null,
    firstByteSniff: null,
    contentType: null,
    firstAudioMs: null,
    decodedSec: 0,
    wallSpanMs: 0,
    maxGapMs: null,
    sustained30s: false,
    verdict: "untested",
    failureStage: "not_tested",
    failureDetail: reason,
  };
}

function apiCandidateFromStation(station, { slot, group, category, source }) {
  const rawUrl = String(station.url_resolved || station.url || "");
  const name = safeText(station.name || "unnamed", 80);
  const stationUuid = String(station.stationuuid || "");
  return {
    slot,
    group,
    category,
    source,
    name,
    codec: String(station.codec || "UNKNOWN"),
    bitrate: Number(station.bitrate) || 0,
    hls: Number(station.hls) || 0,
    stationUuid,
    url: rawUrl,
    redactedId: redactedId(`${stationUuid}\n${rawUrl}\n${name}`),
  };
}

function summarizeDiscovery(results) {
  return results.map((item) => ({
    region: item.region,
    query: item.query,
    limit: item.limit,
    status: item.status,
    rows: item.rows,
    uniqueStationIds: item.uniqueStationIds,
    mirror: item.mirror,
    durationMs: item.durationMs,
    error: item.error,
  }));
}

async function fetchMirrorJson(pathname, params) {
  const errors = [];
  for (const mirror of API_MIRRORS) {
    const started = performance.now();
    try {
      const url = new URL(pathname, mirror);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, "Accept": "application/json" },
        signal: AbortSignal.timeout(18000),
      });
      if (!response.ok) {
        errors.push(`http_${response.status}`);
        continue;
      }
      const data = await response.json();
      if (!Array.isArray(data)) {
        errors.push("invalid_json_shape");
        continue;
      }
      return {
        ok: true,
        data,
        mirror: new URL(mirror).hostname,
        durationMs: Math.round(performance.now() - started),
      };
    } catch (error) {
      const code = error?.name === "TimeoutError" ? "timeout" : (error?.cause?.code || error?.code || "network");
      errors.push(safeText(code, 40));
    }
  }
  return { ok: false, error: errors.join(",") || "unavailable" };
}

async function discoverLivePools({ apiDelayMs }) {
  const discovery = [];
  const pools = new Map();
  let combined = [];
  for (let index = 0; index < REGION_QUERIES.length; index += 1) {
    const spec = REGION_QUERIES[index];
    if (index > 0) await sleep(apiDelayMs);
    const params = {
      hidebroken: "true",
      order: "votes",
      reverse: "true",
      limit: spec.limit,
      ...spec.params,
    };
    const result = await fetchMirrorJson("/json/stations/search", params);
    if (!result.ok) {
      discovery.push({
        region: spec.region,
        query: spec.query,
        limit: spec.limit,
        status: "failed",
        rows: 0,
        uniqueStationIds: 0,
        mirror: null,
        durationMs: null,
        error: result.error,
      });
      continue;
    }
    const rows = result.data.slice(0, spec.limit);
    const stationIds = new Set(rows.map((item) => String(item.stationuuid || "")).filter(Boolean));
    discovery.push({
      region: spec.region,
      query: spec.query,
      limit: spec.limit,
      status: "ok",
      rows: rows.length,
      uniqueStationIds: stationIds.size,
      mirror: result.mirror,
      durationMs: result.durationMs,
      error: null,
    });
    const source = `radio-browser@${result.mirror}`;
    for (const station of rows) {
      if (!station || !(station.url_resolved || station.url)) continue;
      const item = apiCandidateFromStation(station, {
        slot: `${spec.region}-${spec.query}`,
        group: spec.region,
        category: spec.query,
        source,
      });
      if (!pools.has(spec.region)) pools.set(spec.region, []);
      pools.get(spec.region).push(item);
      combined.push(item);
    }
  }
  return { discovery, pools, combined };
}

async function generateControls({ durationSec, workDir, ffmpegPath = "ffmpeg" }) {
  const fixtureDuration = Math.max(durationSec + 8, 20);
  const wavPath = join(workDir, "continuous.wav");
  const hlsPath = join(workDir, "ok.m3u8");
  const badPath = join(workDir, "bad.m3u8");

  const wavRun = spawnSync(ffmpegPath, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=44100:duration=${fixtureDuration}`,
    "-ac", "1", "-c:a", "pcm_s16le", wavPath,
  ], { encoding: "utf8" });
  if (wavRun.status !== 0) throw new Error("Failed to generate local WAV control");

  const hlsRun = spawnSync(ffmpegPath, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=660:sample_rate=48000:duration=${fixtureDuration}`,
    "-c:a", "aac", "-b:a", "96k",
    "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_playlist_type", "vod",
    "-hls_segment_filename", join(workDir, "seg-%03d.ts"), hlsPath,
  ], { encoding: "utf8" });
  if (hlsRun.status !== 0) throw new Error("Failed to generate local HLS control");

  await writeFile(badPath, [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXTINF:2.0,",
    "missing-segment.ts",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n"), "utf8");

  return { wavPath, hlsPath, badPath };
}

function contentTypeForFile(name) {
  if (name.endsWith(".wav")) return "audio/wav";
  if (name.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (name.endsWith(".ts")) return "video/mp2t";
  return "application/octet-stream";
}

async function startControlServer(workDir) {
  const allowed = /^(continuous\.wav|ok\.m3u8|bad\.m3u8|seg-\d{3}\.ts)$/;
  const server = http.createServer(async (request, response) => {
    try {
      const parsed = new URL(request.url || "/", "http://127.0.0.1");
      const name = basename(parsed.pathname);
      if (parsed.pathname === "/missing-segment.ts") {
        response.writeHead(404, { "Content-Type": "text/plain" });
        response.end("missing\n");
        return;
      }
      if (!allowed.test(name)) {
        response.writeHead(404, { "Content-Type": "text/plain" });
        response.end("not found\n");
        return;
      }
      const filePath = join(workDir, name);
      const fileStat = await stat(filePath);
      const headers = {
        "Content-Type": contentTypeForFile(name),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      };
      const range = request.headers.range;
      if (range && /^bytes=\d*-\d*$/.test(range)) {
        const [startText, endText] = range.replace(/^bytes=/, "").split("-");
        const start = startText ? Number(startText) : 0;
        const end = endText ? Math.min(Number(endText), fileStat.size - 1) : fileStat.size - 1;
        if (start > end || start >= fileStat.size) {
          response.writeHead(416, { "Content-Range": `bytes */${fileStat.size}` });
          response.end();
          return;
        }
        headers["Content-Range"] = `bytes ${start}-${end}/${fileStat.size}`;
        headers["Content-Length"] = String(end - start + 1);
        response.writeHead(206, headers);
        if (request.method === "HEAD") {
          response.end();
          return;
        }
        createReadStream(filePath, { start, end }).pipe(response);
        return;
      }
      headers["Content-Length"] = String(fileStat.size);
      response.writeHead(200, headers);
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      createReadStream(filePath).pipe(response);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("not found\n");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return { server, port: address.port };
}

function assertNoUrls(value, path = "report") {
  if (typeof value === "string") {
    if (/(?:https?|rtmp|rtmps|rtsp|mms|mmsh|icy):\/\/\S+/i.test(value)) {
      throw new Error(`Refusing output: URL-like value at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoUrls(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) assertNoUrls(item, `${path}.${key}`);
  }
}

function ffmpegVersionLine(ffmpegPath = "ffmpeg") {
  const run = spawnSync(ffmpegPath, ["-version"], { encoding: "utf8" });
  return safeText((run.stdout || "").split("\n")[0] || "ffmpeg unavailable", 120);
}

function summarizeReport(report) {
  const lines = [];
  lines.push(`Radio source sampling ${report.schemaVersion} (${report.environment.startedAt})`);
  lines.push(`mode=${report.mode} duration=${report.durationSec}s node=${report.environment.node} ffmpeg=${report.environment.ffmpeg}`);
  lines.push("");
  lines.push("slot | group | category | protocol | codec(meta/measured) | http | ttfb/audio ms | decoded/wall s | gap ms | verdict | stage");
  for (const row of report.samples) {
    lines.push([
      row.slot,
      row.group,
      row.category,
      row.protocol,
      `${row.metadataCodec}/${row.measuredCodec || "-"}`,
      row.httpStatus ?? "-",
      `${row.ttfbMs ?? "-"} / ${row.firstAudioMs ?? "-"}`,
      `${row.decodedSec} / ${(row.wallSpanMs / 1000).toFixed(1)}`,
      row.maxGapMs ?? "-",
      row.verdict,
      row.failureStage || "-",
    ].join(" | "));
  }
  if (report.discovery) {
    lines.push("");
    lines.push(`Discovery rows=${report.discoverySummary.queryRowsReturned}, unique=${report.discoverySummary.uniqueStationIds}, plannedReal=${report.discoverySummary.plannedRealSamples}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function runCheck(options = {}) {
  const mode = options.mode || "all";
  const durationSec = options.durationSec || DEFAULT_DURATION_SEC;
  const apiDelayMs = options.apiDelayMs ?? 700;
  const ffmpegPath = options.ffmpegPath || "ffmpeg";
  const startedAt = new Date().toISOString();
  const samples = [];
  let discovery = null;
  let pools = new Map();

  if (mode === "all" || mode === "live") {
    const discovered = await discoverLivePools({ apiDelayMs });
    discovery = discovered.discovery;
    pools = discovered.pools;
  }

  const workDir = await mkdtemp(join(tmpdir(), "mytv-radio-controls-"));
  let controlServer = null;
  try {
    if (mode === "all" || mode === "controls") {
      const fixtures = await generateControls({ durationSec, workDir, ffmpegPath });
      const { server, port } = await startControlServer(workDir);
      controlServer = server;
      const localBase = `http://127.0.0.1:${port}`;
      const controls = [
        {
          slot: "CTL-01", group: "本地", category: "连续音频", source: "local-control",
          name: "本地连续 WAV", codec: "PCM", hls: 0, bitrate: 0,
          redactedId: "local-wav", url: `${localBase}/continuous.wav`,
        },
        {
          slot: "CTL-02", group: "本地", category: "HLS 正例", source: "local-control",
          name: "本地可控 HLS（有效分片）", codec: "AAC", hls: 1, bitrate: 96,
          redactedId: "local-hls-ok", url: `${localBase}/ok.m3u8`,
        },
        {
          slot: "CTL-03", group: "本地", category: "HLS 200 非音频", source: "local-control",
          name: "本地 HLS（200 清单但分片缺失）", codec: "AAC", hls: 1, bitrate: 96,
          redactedId: "local-hls-bad", url: `${localBase}/bad.m3u8`,
        },
      ];
      for (const control of controls) samples.push(await probeCandidate(control, { durationSec, ffmpegPath }));
      controlServer.close();
      controlServer = null;
    }

    if (mode === "all" || mode === "live") {
      for (const spec of LIVE_SAMPLE_SPECS) {
        const selected = resolveCandidate(spec, pools);
        if (!selected) {
          const placeholder = {
            slot: spec.slot,
            group: spec.group,
            category: spec.category,
            source: "radio-browser@unresolved",
            name: spec.name,
            codec: spec.codec || "UNKNOWN",
            hls: spec.hls,
            bitrate: 0,
            url: "",
            redactedId: redactedId(`${spec.slot}\n${spec.name}`),
          };
          samples.push(makeUntested(placeholder, "selection_not_found_or_api_unavailable"));
          continue;
        }
        const candidate = { ...selected, slot: spec.slot, group: spec.group, category: spec.category };
        samples.push(await probeCandidate(candidate, { durationSec, ffmpegPath }));
      }
    }
  } finally {
    if (controlServer) await new Promise((resolve) => controlServer.close(resolve));
    await rm(workDir, { recursive: true, force: true });
  }

  const discoverySummary = discovery ? {
    queryRowsReturned: discovery.reduce((sum, item) => sum + item.rows, 0),
    uniqueStationIds: new Set(pools.size ? [...pools.values()].flat().map((item) => item.stationUuid) : []).size,
    plannedRealSamples: LIVE_SAMPLE_SPECS.length,
    completedRealSamples: samples.filter((item) => !item.slot.startsWith("CTL-")).length,
  } : null;

  const report = {
    schemaVersion: SCRIPT_VERSION,
    mode,
    durationSec,
    environment: {
      startedAt,
      finishedAt: new Date().toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown",
      platform: process.platform,
      osRelease: osRelease(),
      node: process.version,
      ffmpeg: ffmpegVersionLine(ffmpegPath),
      apiMirrorsConfigured: API_MIRRORS.map((item) => new URL(item).hostname),
      explicitProxyEnv: Boolean(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy),
    },
    methodology: {
      firstByte: "独立 GET 请求收到首个响应体字节；HLS 此处为清单首字节",
      firstAudio: "ffmpeg 启动至 stdout 首个解码 PCM 块（16kHz/mono/s16le）",
      sustained: `墙钟读取 ${durationSec}s，PCM 解码 >= ${Math.max(1, durationSec - 1)}s，墙钟跨度 >= ${Math.max(1, Math.round(durationSec - 2.5))}s，块间最大间隔 <= ${STALL_THRESHOLD_MS}ms`,
      successRule: "仅解码 PCM 且持续达标记为 success；HTTP 200 或清单解析成功不单独记可听",
    },
    discovery: discovery ? summarizeDiscovery(discovery) : null,
    discoverySummary,
    samples,
  };

  assertNoUrls(report);
  return report;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/check-radio-source-samples.mjs [--mode all|controls|live] [--duration 30] [--out FILE] [--print-json]");
    return;
  }
  const report = await runCheck(options);
  if (options.out) {
    const { writeFile: writeOutput } = await import("node:fs/promises");
    await writeOutput(options.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (options.printJson) console.log(JSON.stringify(report, null, 2));
  else console.log(summarizeReport(report));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const safeMessage = safeText(error?.message || "unknown error", 240)
      .replace(/(?:https?|rtmp|rtmps|rtsp|mms|mmsh|icy):\/\/\S+/gi, "[redacted-url]");
    console.error(`radio-source-sampling failed: ${safeMessage}`);
    process.exitCode = 1;
  });
}
