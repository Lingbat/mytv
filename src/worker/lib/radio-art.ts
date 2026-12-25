import type { Env } from "../env";
import { HttpError } from "./http";
import { assertSafeUrl } from "./safe-fetch";

/**
 * Same-origin radio artwork proxy.
 *
 * The upstream artwork URL is looked up only on the server, revalidated with
 * assertSafeUrl for the initial hop and every manual redirect, bounded by an
 * overall timeout and 512 KiB, and returned only when the MIME type is image/*.
 * Errors never include the upstream URL.
 */

export const RADIO_ART_TIMEOUT_MS = 5000;
export const RADIO_ART_MAX_BYTES = 512 * 1024;
export const RADIO_ART_MAX_REDIRECTS = 2;
const RADIO_ART_CACHE_CONTROL = "private, max-age=604800";
const STATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface RadioArtDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface ArtworkRow {
  artwork_url: string | null;
}

function artNotFound(): HttpError {
  return new HttpError(404, "radio_art_not_found", "电台台标不存在");
}

function artUnavailable(): HttpError {
  return new HttpError(502, "radio_art_unavailable", "电台台标暂时无法加载，请稍后重试");
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isMissingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*radio_/i.test(message);
}

async function lookupRadioArtworkUrl(env: Env, stationId: string): Promise<string> {
  try {
    const station = await env.DB.prepare(
      `SELECT st.artwork AS artwork_url
       FROM radio_stations st
       JOIN radio_versions ver ON ver.id = st.version_id
       JOIN radio_sources src
         ON src.id = ver.source_id
        AND src.active_version_id = ver.id
       WHERE st.station_id = ?
         AND src.enabled = 1
       ORDER BY ver.created_at DESC, ver.id DESC
       LIMIT 1`,
    )
      .bind(stationId)
      .first<ArtworkRow>();
    const artwork = cleanText(station?.artwork_url);
    if (artwork) return artwork;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }

  try {
    const station = await env.DB.prepare(
      `SELECT artwork AS artwork_url
       FROM radio_stations
       WHERE station_id = ?
       ORDER BY version_id DESC
       LIMIT 1`,
    )
      .bind(stationId)
      .first<ArtworkRow>();
    const artwork = cleanText(station?.artwork_url);
    if (artwork) return artwork;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }

  try {
    const station = await env.DB.prepare(
      "SELECT artwork_url FROM radio_directory_stations WHERE station_id = ? LIMIT 1",
    )
      .bind(stationId)
      .first<ArtworkRow>();
    return cleanText(station?.artwork_url);
  } catch (error) {
    if (isMissingTable(error)) return "";
    throw error;
  }
}

function abortError(): Error {
  return new Error("aborted");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function cancelResponse(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    /* ignore */
  }
}

function normalizedImageType(raw: string | null): string {
  const mime = (raw ?? "").split(";", 1)[0].trim().toLowerCase();
  if (!/^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime)) return "";
  return mime;
}

async function readBoundedImage(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) throw artUnavailable();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > RADIO_ART_MAX_BYTES) {
        try {
          void reader.cancel().catch(() => {});
        } catch {
          /* ignore */
        }
        throw artUnavailable();
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      /* ignore */
    }
    if (error instanceof HttpError) throw error;
    throw artUnavailable();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  if (total === 0) throw artUnavailable();
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** Fetch and proxy one station artwork. Raw upstream addresses never escape. */
export async function fetchRadioArtwork(
  env: Env,
  stationId: string,
  deps: RadioArtDeps = {},
): Promise<Response> {
  if (typeof stationId !== "string" || !STATION_ID_PATTERN.test(stationId)) {
    throw artNotFound();
  }

  let rawArtwork: string;
  try {
    rawArtwork = await lookupRadioArtworkUrl(env, stationId);
  } catch {
    throw artUnavailable();
  }
  if (!rawArtwork) throw artNotFound();

  let target: URL;
  try {
    target = await assertSafeUrl(rawArtwork);
  } catch {
    throw artUnavailable();
  }

  const fetchImpl = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timeoutMs = Math.max(1, deps.timeoutMs ?? RADIO_ART_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let redirects = 0;
    for (;;) {
      let upstream: Response;
      try {
        upstream = await raceWithAbort(
          fetchImpl(target.href, {
            method: "GET",
            redirect: "manual",
            headers: {
              accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*",
              "user-agent": "MyTV-Radio-Art/0.14.2",
            },
            signal: controller.signal,
          }),
          controller.signal,
        );
      } catch {
        throw artUnavailable();
      }

      if (REDIRECT_STATUSES.has(upstream.status)) {
        const location = upstream.headers.get("location");
        cancelResponse(upstream);
        if (!location || redirects >= RADIO_ART_MAX_REDIRECTS) {
          throw artUnavailable();
        }
        let nextRaw: string;
        try {
          nextRaw = new URL(location, target).toString();
        } catch {
          throw artUnavailable();
        }
        try {
          // Revalidate every hop: no private addresses, credentials or non-http(s).
          target = await assertSafeUrl(nextRaw);
        } catch {
          throw artUnavailable();
        }
        redirects += 1;
        continue;
      }

      if (upstream.status !== 200) {
        cancelResponse(upstream);
        throw artUnavailable();
      }

      const contentType = normalizedImageType(upstream.headers.get("content-type"));
      if (!contentType) {
        cancelResponse(upstream);
        throw artUnavailable();
      }

      const declared = upstream.headers.get("content-length");
      if (
        declared &&
        /^\d+$/.test(declared.trim()) &&
        Number(declared.trim()) > RADIO_ART_MAX_BYTES
      ) {
        cancelResponse(upstream);
        throw artUnavailable();
      }

      const bytes = await readBoundedImage(upstream, controller.signal);
      const headers = new Headers();
      headers.set("content-type", contentType);
      headers.set("cache-control", RADIO_ART_CACHE_CONTROL);
      headers.set("content-length", String(bytes.byteLength));
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-security-policy", "default-src 'none'; sandbox");
      headers.set("cross-origin-resource-policy", "same-origin");
      return new Response(bytes, { status: 200, headers });
    }
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 502)) {
      throw error;
    }
    throw artUnavailable();
  } finally {
    clearTimeout(timer);
  }
}

export const proxyRadioArtwork = fetchRadioArtwork;
export const getRadioArtwork = fetchRadioArtwork;
