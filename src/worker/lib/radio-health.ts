import type { Env } from "../env";
import { HttpError } from "./http";
import { resolveRadioPlayback } from "./radio-store";
import { assertSafeUrl } from "./safe-fetch";
import { buildUpstreamHeaders } from "./upstream";

const HEALTH_CACHE_MS = 30_000;
const PROBE_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;
const MAX_PROBE_ERROR_CODE = 80;
const inFlightProbes = new Map<string, Promise<RadioHealthDTO>>();

export type RadioHealthStatus = "ok" | "failed";

export interface RadioHealthDTO {
  stationId: string;
  streamId: string;
  status: RadioHealthStatus;
  checkedAt: number;
  latencyMs: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  cached: boolean;
}

interface RadioHealthRow {
  stream_id: string;
  station_id: string;
  status: string;
  checked_at: number | null;
  latency_ms: number | null;
  http_status: number | null;
  error_code: string | null;
  consecutive_failures: number;
}

class ProbeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ProbeError";
  }
}

function safeErrorCode(value: unknown, fallback = "network_error"): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, MAX_PROBE_ERROR_CODE) || fallback;
}

function dtoFromRow(row: RadioHealthRow, cached: boolean): RadioHealthDTO {
  return {
    stationId: row.station_id,
    streamId: row.stream_id,
    status: row.status === "ok" ? "ok" : "failed",
    checkedAt: Number(row.checked_at) || 0,
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    errorCode: row.error_code ? safeErrorCode(row.error_code) : null,
    cached,
  };
}

function withinDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new ProbeError("timeout"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeError("timeout")), remaining);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

async function probeWithRedirects(
  rawUrl: string,
  headers: Headers,
  signal: AbortSignal | undefined,
  deadline: number,
  redirects = 0,
): Promise<Response> {
  if (signal?.aborted || Date.now() >= deadline) throw new ProbeError("timeout");
  let url: URL;
  try {
    // Fail-closed DNS check (DoH) on the initial URL and every redirect hop so
    // a public hostname resolving to a private/reserved IP can never be probed.
    url = await withinDeadline(assertSafeUrl(rawUrl, false), deadline);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    if (error instanceof HttpError && error.code === "source_dns_unavailable") {
      throw new ProbeError("dns_unavailable");
    }
    throw new ProbeError("unsafe_upstream");
  }
  if (signal?.aborted || Date.now() >= deadline) throw new ProbeError("timeout");
  const response = await fetch(url.href, {
    method: "GET",
    headers,
    redirect: "manual",
    signal,
  });
  if (![301, 302, 303, 307, 308].includes(response.status)) return response;
  const location = response.headers.get("location");
  try { await response.body?.cancel?.(); } catch { /* ignore body cancellation */ }
  if (!location) throw new ProbeError("redirect_without_location");
  if (redirects >= MAX_REDIRECTS) throw new ProbeError("redirect_limit");
  let next: string;
  try {
    next = new URL(location, url).href;
  } catch {
    throw new ProbeError("invalid_redirect");
  }
  return probeWithRedirects(next, headers, signal, deadline, redirects + 1);
}

async function readHealthRow(env: Env, streamId: string): Promise<RadioHealthRow | null> {
  return env.DB.prepare(
    `SELECT stream_id, station_id, status, checked_at, latency_ms, http_status,
            error_code, consecutive_failures
     FROM radio_health WHERE stream_id = ? LIMIT 1`,
  )
    .bind(streamId)
    .first<RadioHealthRow>();
}

async function writeHealthRow(
  env: Env,
  stationId: string,
  streamId: string,
  status: RadioHealthStatus,
  checkedAt: number,
  latencyMs: number,
  httpStatus: number | null,
  errorCode: string | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO radio_health
       (stream_id, station_id, status, checked_at, latency_ms, http_status,
        error_code, error_message, consecutive_failures, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT(stream_id) DO UPDATE SET
       station_id = excluded.station_id,
       status = excluded.status,
       checked_at = excluded.checked_at,
       latency_ms = excluded.latency_ms,
       http_status = excluded.http_status,
       error_code = excluded.error_code,
       error_message = NULL,
       consecutive_failures = CASE
         WHEN excluded.status = 'ok' THEN 0
         ELSE radio_health.consecutive_failures + 1
       END,
       updated_at = excluded.updated_at`,
  )
    .bind(
      streamId,
      stationId,
      status,
      checkedAt,
      Math.max(0, Math.round(latencyMs)),
      httpStatus,
      errorCode ? safeErrorCode(errorCode) : null,
      status === "ok" ? 0 : 1,
      checkedAt,
    )
    .run();
}

/**
 * Lightweight on-demand reachability probe for one currently active radio
 * stream. It verifies upstream availability and first-byte progress, not a
 * full audio decode; results are cached for 30 seconds in radio_health.
 */
export function checkRadioStreamHealth(
  env: Env,
  stationId: string,
  streamId: string,
): Promise<RadioHealthDTO> {
  const key = `${stationId}\u0000${streamId}`;
  const pending = inFlightProbes.get(key);
  if (pending) return pending;
  let task: Promise<RadioHealthDTO>;
  task = checkRadioStreamHealthOnce(env, stationId, streamId).finally(() => {
    if (inFlightProbes.get(key) === task) inFlightProbes.delete(key);
  });
  inFlightProbes.set(key, task);
  return task;
}

async function checkRadioStreamHealthOnce(
  env: Env,
  stationId: string,
  streamId: string,
): Promise<RadioHealthDTO> {
  const resolved = await resolveRadioPlayback(env, stationId, streamId);
  const now = Date.now();
  const existing = await readHealthRow(env, streamId);
  if (
    existing &&
    existing.station_id === stationId &&
    existing.status !== "untested" &&
    Number(existing.checked_at) > 0 &&
    now - Number(existing.checked_at) >= 0 &&
    now - Number(existing.checked_at) < HEALTH_CACHE_MS
  ) {
    return dtoFromRow(existing, true);
  }

  const startedAt = Date.now();
  const deadline = startedAt + PROBE_TIMEOUT_MS;
  let status: RadioHealthStatus = "failed";
  let httpStatus: number | null = null;
  let errorCode: string | null = null;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = setTimeout(() => {
    try { controller?.abort(); } catch { /* ignore abort failure */ }
  }, PROBE_TIMEOUT_MS);
  try {
    const response = await probeWithRedirects(
      resolved.resource.url,
      buildUpstreamHeaders(resolved.resource.headers),
      controller ? controller.signal : undefined,
      deadline,
    );
    httpStatus = response.status;
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* ignore body cancellation */ }
      errorCode = `http_${response.status}`;
    } else {
      const reader = response.body && typeof response.body.getReader === "function"
        ? response.body.getReader()
        : null;
      if (!reader) {
        // A successful status without any audio bytes (204/empty body) is not
        // evidence that the stream can be heard.
        errorCode = "empty_body";
      } else {
        try {
          const first = await reader.read();
          if (first && first.done === false && first.value && first.value.byteLength > 0) {
            status = "ok";
          } else {
            errorCode = "empty_body";
          }
        } finally {
          try { await reader.cancel(); } catch { /* ignore cancel */ }
        }
      }
    }
  } catch (error) {
    errorCode = controller?.signal?.aborted
      ? "timeout"
      : error instanceof ProbeError
        ? safeErrorCode(error.code)
        : error instanceof HttpError
          ? safeErrorCode(error.code)
          : "network_error";
  } finally {
    clearTimeout(timeout);
  }

  const checkedAt = Date.now();
  const latencyMs = checkedAt - startedAt;
  await writeHealthRow(
    env,
    stationId,
    streamId,
    status,
    checkedAt,
    latencyMs,
    httpStatus,
    errorCode,
  );
  return {
    stationId,
    streamId,
    status,
    checkedAt,
    latencyMs,
    httpStatus,
    errorCode,
    cached: false,
  };
}
