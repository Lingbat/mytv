import { isBlockedIpv4, isBlockedIpv6 } from "./safe-fetch";

/** Fail-closed DNS and URL guards shared by the HPP API proxy and media policy. */
export const HPP_DOH_TIMEOUT_MS = 1_500;
export const HPP_DOH_MAX_BYTES = 64 * 1024;
export const HPP_MAX_UPSTREAM_REQUESTS = 1;

const HPP_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_LOCAL_HOSTS = new Set(["localhost", "localhost.localdomain"]);
const BLOCKED_LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa", ".lan"];

export type HppHostResolution = "allowed" | "blocked" | "unavailable";

type HostClassification =
  | { kind: "ipv4"; value: number }
  | { kind: "ipv6"; bytes: Uint8Array }
  | { kind: "name"; host: string }
  | { kind: "invalid" };

type ResolvedAddress =
  | { family: 4; value: number }
  | { family: 6; bytes: Uint8Array };

type DohResult =
  | { ok: true; addresses: ResolvedAddress[] }
  | { ok: false };

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function parseIpv4Strict(input: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(input)) return null;
  const parts = input.split(".");
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

function parseIpv6(input: string): Uint8Array | null {
  if (!input || input.includes("%")) return null;
  let host = input.toLowerCase();
  if (host.includes(".")) {
    const lastColon = host.lastIndexOf(":");
    if (lastColon < 0) return null;
    const embedded = parseIpv4Strict(host.slice(lastColon + 1));
    if (embedded === null) return null;
    host = `${host.slice(0, lastColon + 1)}${((embedded >>> 16) & 0xffff).toString(16)}:${(embedded & 0xffff).toString(16)}`;
  }
  const double = host.indexOf("::");
  let groups: string[];
  if (double >= 0) {
    if (host.indexOf("::", double + 2) >= 0) return null;
    const left = host.slice(0, double);
    const right = host.slice(double + 2);
    const leftGroups = left ? left.split(":") : [];
    const rightGroups = right ? right.split(":") : [];
    const missing = 8 - leftGroups.length - rightGroups.length;
    if (missing < 1) return null;
    groups = [...leftGroups, ...Array.from({ length: missing }, () => "0"), ...rightGroups];
  } else {
    groups = host.split(":");
    if (groups.length !== 8) return null;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const word = Number.parseInt(groups[i], 16);
    bytes[i * 2] = (word >>> 8) & 0xff;
    bytes[i * 2 + 1] = word & 0xff;
  }
  return bytes;
}

function classifyHost(raw: string): HostClassification {
  let host = raw.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host || host.endsWith(".") || host.length > 253 || /[\u0000-\u0020\u007f-\u009f/?#\\@]/.test(host)) {
    return { kind: "invalid" };
  }
  if (host.includes(":")) {
    const bytes = parseIpv6(host);
    return bytes ? { kind: "ipv6", bytes } : { kind: "invalid" };
  }
  const ipv4 = parseIpv4Strict(host);
  if (ipv4 !== null) return { kind: "ipv4", value: ipv4 };
  if (/^[0-9.]+$/.test(host)) return { kind: "invalid" };
  if (BLOCKED_LOCAL_HOSTS.has(host)) return { kind: "name", host };
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL.test(label))) return { kind: "invalid" };
  return { kind: "name", host };
}

function isBlockedAddress(address: ResolvedAddress): boolean {
  return address.family === 4
    ? isBlockedIpv4(address.value)
    : isBlockedIpv6(address.bytes);
}

/** Exact HTTPS-443, no-credentials, exact-host match used by both HPP fetch paths. */
export function hppUrlMatchesHost(url: URL, expectedHost: string): boolean {
  const host = expectedHost.toLowerCase();
  return url.protocol === "https:"
    && url.port === ""
    && !url.username
    && !url.password
    && host.length > 0
    && url.hostname.toLowerCase() === host;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  let rejectAbort: ((error: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  void abortPromise.catch(() => {});

  const onAbort = () => {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // ignore cancellation failures
    }
    rejectAbort?.(new Error("aborted"));
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return null;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

function parseDohAnswer(data: unknown, expected: "A" | "AAAA"): ResolvedAddress[] | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const root = data as { Status?: unknown; TC?: unknown; Answer?: unknown };
  if (root.Status !== undefined && root.Status !== 0) return null;
  if (root.TC === true) return null;
  if (root.Answer === undefined || root.Answer === null) return [];
  if (!Array.isArray(root.Answer)) return null;

  const addresses: ResolvedAddress[] = [];
  for (const item of root.Answer) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as { type?: unknown; data?: unknown };
    if (typeof record.data !== "string") {
      if (record.type === 1 || record.type === 28 || record.type === "A" || record.type === "AAAA") return null;
      continue;
    }
    const raw = record.data.trim();
    const recordType = record.type === undefined ? expected : record.type;
    if (recordType === 1 || recordType === "A") {
      const value = parseIpv4Strict(raw);
      if (value === null) return null;
      addresses.push({ family: 4, value });
    } else if (recordType === 28 || recordType === "AAAA") {
      const bytes = parseIpv6(raw);
      if (!bytes) return null;
      addresses.push({ family: 6, bytes });
    }
  }
  return addresses;
}

async function fetchDoh(
  host: string,
  type: "A" | "AAAA",
  parentSignal: AbortSignal | undefined,
  fetcher: FetchLike,
): Promise<DohResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HPP_DOH_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  else parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const url = `${HPP_DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`;
    const response = await fetcher(url, {
      method: "GET",
      headers: {
        accept: "application/dns-json",
        "accept-encoding": "identity",
      },
      redirect: "manual",
      signal: controller.signal,
    });
    const responseType = (response as { type?: string }).type;
    if (response.status !== 200 || response.redirected || responseType === "opaqueredirect") {
      await response.body?.cancel().catch(() => {});
      return { ok: false };
    }
    const text = await readBoundedText(response, HPP_DOH_MAX_BYTES, controller.signal);
    if (text === null) return { ok: false };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false };
    }
    const addresses = parseDohAnswer(parsed, type);
    return addresses ? { ok: true, addresses } : { ok: false };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Resolve a host through Cloudflare DoH and fail closed on every ambiguity:
 * timeout, non-200, redirect, malformed/truncated JSON, missing addresses, or
 * any loopback/private/link-local/reserved/mapped IPv4/IPv6 answer.
 */
export async function checkHppHostResolution(
  rawHost: string,
  options: { signal?: AbortSignal; fetcher?: FetchLike } = {},
): Promise<HppHostResolution> {
  const classified = classifyHost(rawHost);
  if (classified.kind === "invalid") return "unavailable";
  if (classified.kind === "ipv4") return isBlockedIpv4(classified.value) ? "blocked" : "allowed";
  if (classified.kind === "ipv6") return isBlockedIpv6(classified.bytes) ? "blocked" : "allowed";

  const host = classified.host;
  if (BLOCKED_LOCAL_HOSTS.has(host) || BLOCKED_LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return "blocked";
  }

  const fetcher: FetchLike = options.fetcher ?? fetch;
  const [a, aaaa] = await Promise.all([
    fetchDoh(host, "A", options.signal, fetcher),
    fetchDoh(host, "AAAA", options.signal, fetcher),
  ]);
  if (!a.ok || !aaaa.ok) return "unavailable";
  const addresses = [...a.addresses, ...aaaa.addresses];
  if (addresses.length === 0) return "unavailable";
  if (addresses.some(isBlockedAddress)) return "blocked";
  return "allowed";
}

/** Convenience predicate used by the media policy: only a fully public host passes. */
export async function isHppPublicDestination(
  url: URL,
  expectedHost: string,
  options: { signal?: AbortSignal; fetcher?: FetchLike } = {},
): Promise<boolean> {
  if (!hppUrlMatchesHost(url, expectedHost)) return false;
  return (await checkHppHostResolution(url.hostname, options)) === "allowed";
}
