import { HttpError } from "./http";
import { decodeRemoteText, type RemoteTextEncoding } from "./text-encoding";

/**
 * Server-side fetch for admin-supplied source URLs.
 *
 * The guard has two layers:
 *  1. Synchronous URL checks: scheme, embedded credentials, restricted
 *     hostnames and IP-literal ranges (including legacy decimal/hex/octal
 *     IPv4 forms and private/reserved IPv6 ranges).
 *  2. Fail-closed DNS-over-HTTPS lookup for hostnames BEFORE the real fetch.
 *     DoH outage, timeout, malformed data or a hostname that yields no public
 *     address rejects the request. Application code cannot bind the runtime's
 *     later connection to this resolved answer, so DNS rebinding remains a
 *     platform egress-isolation concern rather than an application guarantee.
 *
 * Redirects are followed manually (max 4 by default) and every hop is
 * re-validated with the same checks. Bodies are read as a stream and aborted
 * once they exceed the byte cap. Error messages never contain the upstream
 * URL or raw fetch error text.
 */

export const MAX_FETCH_BYTES = 1024 * 1024;
export const SAFE_FETCH_TIMEOUT_MS = 12_000;
export const SAFE_FETCH_MAX_REDIRECTS = 4;
const DNS_TIMEOUT_MS = 1200;
const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX_ENTRIES = 200;
const DEFAULT_USER_AGENT = "MyTV-Cloudflare/1.0 (live playlist importer)";

export interface SafeFetchOptions {
  /**
   * Enforce HTTPS on the initial URL and every redirect, before DNS lookup.
   * Omit only for subscription-config reads; media/plugin paths keep this set.
   */
  httpsOnly?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  userAgent?: string;
  /** Caller policy checked after SSRF checks and immediately before every real fetch. */
  validateUrl?: (url: URL) => void;
}

export interface SafeFetchResult {
  text: string;
  finalUrl?: string;
  contentType?: string;
  /** Concrete encoding selected by BOM / XML declaration / Content-Type. */
  encoding?: RemoteTextEncoding;
}

export interface SafeFetchBytesResult {
  bytes: Uint8Array;
  finalUrl?: string;
  contentType?: string;
}

/* -------------------------------------------------------------------------- */
/* URL / IP validation                                                        */
/* -------------------------------------------------------------------------- */

function unsafeUrl(message = "远程源地址不合法或指向受限网络"): HttpError {
  return new HttpError(400, "unsafe_source_url", message);
}

function invalidUrl(): HttpError {
  return new HttpError(400, "invalid_source_url", "远程源地址格式无效，请填写 http/https 地址");
}

interface ParsedIpv4 {
  /** True when the host looked like an IP literal (even if malformed). */
  ipLike: boolean;
  value: number | null;
}

/**
 * Parse IPv4 literal forms accepted by WHATWG URL, including 1/2/3-part
 * shorthand and decimal/hex/octal numbers. When the host is not IP-like
 * (normal domain) ipLike is false.
 */
function parseIpv4Host(host: string): ParsedIpv4 {
  const h = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!h) return { ipLike: false, value: null };
  if (h.includes(":")) return { ipLike: false, value: null };
  const parts = h.split(".");
  if (parts.length > 4) {
    // A dotted name with letters is a domain; all-numeric forms are invalid IP.
    return { ipLike: /^[0-9a-fA-FxX.]+$/.test(h) && /\d/.test(h), value: null };
  }
  const numbers: number[] = [];
  for (const part of parts) {
    if (!part) return { ipLike: true, value: null };
    let n: number;
    if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
      n = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      n = Number.parseInt(part, 8);
    } else if (/^[0-9]+$/.test(part)) {
      n = Number.parseInt(part, 10);
    } else if (/^[0-9a-fA-FxX.]+$/.test(h) && /\d/.test(h)) {
      // Something like 127.0.0.0x or 127.1a: URL parsing would normally have
      // failed already; treat it as a malformed IP literal.
      return { ipLike: true, value: null };
    } else {
      return { ipLike: false, value: null };
    }
    if (!Number.isFinite(n) || n < 0) return { ipLike: true, value: null };
    numbers.push(n);
  }
  const count = numbers.length;
  for (let i = 0; i < count - 1; i += 1) {
    if (numbers[i] > 255) return { ipLike: true, value: null };
  }
  const maxLast = 256 ** (5 - count) - 1;
  if (numbers[count - 1] > maxLast) return { ipLike: true, value: null };
  let value = numbers[count - 1];
  for (let i = 0; i < count - 1; i += 1) {
    value += numbers[i] * 256 ** (3 - i);
  }
  return { ipLike: true, value: value >>> 0 };
}

/** Strict dotted-decimal IPv4 used for DoH answers and IPv4-embedded IPv6. */
function parseDottedIpv4(input: string): number | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

/** True for private, loopback, link-local, CGNAT, multicast, reserved and doc ranges. */
export function isBlockedIpv4(value: number): boolean {
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  const c = (value >>> 8) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4 + broadcast
  return false;
}

/** Parse an IPv6 literal (without surrounding brackets) into 16 bytes. */
function parseIpv6(input: string): Uint8Array | null {
  let host = input;
  if (!host || host.includes("%")) return null;
  if (host.includes(".")) {
    const lastColon = host.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseDottedIpv4(host.slice(lastColon + 1));
    if (v4 === null) return null;
    host =
      host.slice(0, lastColon + 1) +
      ((v4 >>> 16) & 0xffff).toString(16) +
      ":" +
      (v4 & 0xffff).toString(16);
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
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
    const word = Number.parseInt(groups[i], 16);
    bytes[i * 2] = (word >>> 8) & 0xff;
    bytes[i * 2 + 1] = word & 0xff;
  }
  return bytes;
}

/** True for private, loopback, link-local, multicast, documentation etc. IPv6. */
export function isBlockedIpv6(bytes: Uint8Array): boolean {
  if (bytes.length !== 16) return true;
  const b = (i: number): number => bytes[i];
  // ::/64 (unspecified, loopback, deprecated IPv4-compatible and IPv4-mapped).
  let firstEightZero = true;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== 0) {
      firstEightZero = false;
      break;
    }
  }
  if (firstEightZero) return true;
  if (b(0) === 0x00 && b(1) === 0x64 && b(2) === 0xff && b(3) === 0x9b) return true; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if ((b(0) & 0xfe) === 0xfc) return true; // unique local fc00::/7
  if (b(0) === 0xfe && (b(1) & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (b(0) === 0xfe && (b(1) & 0xc0) === 0xc0) return true; // deprecated site-local fec0::/10
  if (b(0) === 0xff) return true; // multicast ff00::/8
  if (b(0) === 0x01 && b(1) === 0x00 && bytes[2] === 0 && bytes[3] === 0 && bytes[4] === 0 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0) {
    return true; // discard-only 100::/64
  }
  // IETF protocol assignments 2001::/23 (Teredo, ORCHID, benchmarking, ...).
  if (b(0) === 0x20 && b(1) === 0x01 && (b(2) & 0xfe) === 0x00) return true;
  if (b(0) === 0x20 && b(1) === 0x01 && b(2) === 0x0d && b(3) === 0xb8) return true; // documentation 2001:db8::/32
  if (b(0) === 0x20 && b(1) === 0x02) return true; // 6to4 2002::/16
  if (b(0) === 0x3f && b(1) === 0xff && (b(2) & 0xf0) === 0x00) return true; // documentation 3fff::/20
  if (b(0) === 0x5f && b(1) === 0x00) return true; // SRv6 SID 5f00::/16
  return false;
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
];
const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

type HostClassification =
  | { kind: "name"; host: string }
  | { kind: "ipv4"; host: string; value: number }
  | { kind: "ipv6"; host: string; bytes: Uint8Array }
  | { kind: "invalid"; host: string };

function classifyHost(rawHostname: string): HostClassification {
  let host = rawHostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes("%")) return { kind: "invalid", host };
  if (host.includes(":")) {
    const bytes = parseIpv6(host);
    return bytes ? { kind: "ipv6", host, bytes } : { kind: "invalid", host };
  }
  const hostnameNoDot = host.replace(/\.+$/, "");
  const ipv4 = parseIpv4Host(hostnameNoDot);
  if (ipv4.ipLike) {
    return ipv4.value === null
      ? { kind: "invalid", host: hostnameNoDot }
      : { kind: "ipv4", host: hostnameNoDot, value: ipv4.value };
  }
  return { kind: "name", host: hostnameNoDot };
}

function assertAllowedHost(host: string): void {
  if (!host) throw invalidUrl();
  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw unsafeUrl("远程源地址不能指向本机、内网或保留域名");
  }
  // Hostnames are limited to DNS labels; reject control characters, spaces,
  // percent escapes and backslashes that some URL parsers leave untouched.
  if (/[\s\\%]/.test(host)) throw invalidUrl();
  if (host.startsWith(".") || host.includes("..")) throw invalidUrl();
}

/**
 * Validate a raw URL synchronously (no network). Returns a normalized URL.
 * Throws HttpError(400) for malformed, non-http(s), credential-bearing or
 * restricted addresses. Useful for unit tests and for re-validating DB data.
 */
export function validateSourceUrl(raw: string): URL {
  if (typeof raw !== "string") throw invalidUrl();
  const trimmed = raw.trim();
  if (!trimmed) throw new HttpError(400, "invalid_source_url", "请填写远程源地址");
  if (trimmed.length > 4096) throw invalidUrl();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidUrl();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw unsafeUrl("远程源仅支持 http/https 地址");
  }
  if (url.username || url.password) {
    throw unsafeUrl("远程源地址不能包含用户名或密码");
  }
  if (!url.hostname) throw invalidUrl();
  const rawHost = url.hostname;
  const classified = classifyHost(rawHost);
  if (classified.kind === "invalid") throw unsafeUrl();
  if (classified.kind === "ipv4") {
    if (isBlockedIpv4(classified.value)) {
      throw unsafeUrl("远程源地址不能指向本机、内网或保留 IP 地址");
    }
    return url;
  }
  if (classified.kind === "ipv6") {
    if (isBlockedIpv6(classified.bytes)) {
      throw unsafeUrl("远程源地址不能指向本机、内网或保留 IP 地址");
    }
    return url;
  }
  assertAllowedHost(classified.host);
  return url;
}

/* -------------------------------------------------------------------------- */
/* Fail-closed DoH check                                                      */
/* -------------------------------------------------------------------------- */

interface DnsCacheEntry {
  expiresAt: number;
  blocked: boolean;
}

const dnsCache = new Map<string, DnsCacheEntry>();

function cacheDns(host: string, blocked: boolean): void {
  if (dnsCache.size >= DNS_CACHE_MAX_ENTRIES) {
    const oldest = dnsCache.keys().next().value;
    if (oldest !== undefined) dnsCache.delete(oldest);
  }
  dnsCache.set(host, { expiresAt: Date.now() + DNS_CACHE_TTL_MS, blocked });
}

const DOH_PROVIDERS = [
  { hostname: "cloudflare-dns.com", path: "/dns-query" },
  { hostname: "dns.google", path: "/resolve" },
] as const;

async function fetchDoHJson(
  provider: (typeof DOH_PROVIDERS)[number],
  host: string,
  type: "A" | "AAAA",
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DNS_TIMEOUT_MS);
  try {
    const url = `https://${provider.hostname}${provider.path}?name=${encodeURIComponent(host)}&type=${type}`;
    const response = await fetch(url, {
      method: "GET",
      headers: { accept: "application/dns-json", "user-agent": DEFAULT_USER_AGENT },
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      return null;
    }
    const data: unknown = await response.json();
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type DohAnswerState = "blocked" | "allowed" | "empty" | "unavailable";

function classifyDohAnswer(data: unknown, type: "A" | "AAAA"): DohAnswerState {
  if (!data || typeof data !== "object") return "unavailable";
  const payload = data as { Answer?: unknown; Status?: unknown };
  if (payload.Answer !== undefined && !Array.isArray(payload.Answer)) return "unavailable";
  // NXDOMAIN (3), SERVFAIL (2), REFUSED (5), etc. are not usable answers.
  if (typeof payload.Status === "number" && payload.Status !== 0) return "empty";
  const answers = payload.Answer;
  if (!Array.isArray(answers)) return typeof payload.Status === "number" ? "empty" : "unavailable";
  let sawAddress = false;
  for (const entry of answers) {
    if (!entry || typeof entry !== "object") return "unavailable";
    const record = entry as { type?: unknown; data?: unknown };
    if (type === "A" && record.type === 1) {
      if (typeof record.data !== "string") return "unavailable";
      const value = parseDottedIpv4(record.data.trim());
      if (value === null) return "unavailable";
      sawAddress = true;
      if (isBlockedIpv4(value)) return "blocked";
    } else if (type === "AAAA" && record.type === 28) {
      if (typeof record.data !== "string") return "unavailable";
      const bytes = parseIpv6(record.data.trim());
      if (!bytes) return "unavailable";
      sawAddress = true;
      if (isBlockedIpv6(bytes)) return "blocked";
    }
  }
  return sawAddress ? "allowed" : "empty";
}

async function lookupDohFamily(host: string, type: "A" | "AAAA"): Promise<DohAnswerState> {
  for (const provider of DOH_PROVIDERS) {
    const state = classifyDohAnswer(await fetchDoHJson(provider, host, type), type);
    if (state !== "unavailable") return state;
  }
  return "unavailable";
}

function dnsUnavailable(): HttpError {
  return new HttpError(
    502,
    "source_dns_unavailable",
    "无法确认远程源域名解析到公网地址，已拒绝访问",
  );
}

/**
 * Ask the primary DoH whether a hostname resolves to a restricted address,
 * falling back to the secondary provider only when the primary is unavailable.
 * Fail closed on DoH errors, partial family failures, malformed answers and a
 * hostname with no public A/AAAA answer. A successful empty answer for one
 * family is allowed only when the other family produced a public address.
 */
async function hostnameResolvesToBlocked(host: string, useCache = true): Promise<boolean> {
  const cached = useCache ? dnsCache.get(host) : undefined;
  if (cached && cached.expiresAt > Date.now()) return cached.blocked;
  const states = await Promise.all([
    lookupDohFamily(host, "A"),
    lookupDohFamily(host, "AAAA"),
  ]);
  if (states.includes("blocked")) {
    if (useCache) cacheDns(host, true);
    return true;
  }
  if (states.includes("unavailable")) throw dnsUnavailable();
  if (states.every((state) => state === "empty")) throw dnsUnavailable();
  if (!states.includes("allowed")) throw dnsUnavailable();
  if (useCache) cacheDns(host, false);
  return false;
}

export interface SafeUrlOptions {
  /**
   * Bypass the DNS result cache. High-privilege one-off fetches use this so a
   * previously allowed hostname cannot hide a later private/reserved answer.
   */
  freshDns?: boolean;
}

/**
 * Full pre-fetch validation: synchronous URL/IP checks plus fail-closed DoH.
 * Throws HttpError(400) for restricted destinations and HttpError(502) when
 * DNS cannot prove that a hostname resolves to a public address.
 */
export async function assertSafeUrl(
  raw: string,
  httpsOnly = false,
  options: SafeUrlOptions = {},
): Promise<URL> {
  const url = validateSourceUrl(raw);
  if (httpsOnly && url.protocol !== "https:") throw unsafeUrl("该地址和重定向仅支持 HTTPS");
  const classified = classifyHost(url.hostname);
  if (classified.kind === "name") {
    const blocked = await hostnameResolvesToBlocked(classified.host, !options.freshDns);
    if (blocked) {
      throw unsafeUrl("远程源域名解析到了本机、内网或保留 IP 地址，已拒绝访问");
    }
  }
  return url;
}

/* -------------------------------------------------------------------------- */
/* Fetch implementation                                                       */
/* -------------------------------------------------------------------------- */

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

async function readBytesBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw new HttpError(413, "playlist_too_large", "远程源内容超过 1 MiB 限制");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isAborted(signal)) {
      throw new HttpError(504, "source_fetch_timeout", "获取远程源超时，请稍后重试");
    }
    throw new HttpError(502, "source_fetch_failed", "读取远程源内容失败，请稍后重试");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function timeoutError(): HttpError {
  return new HttpError(504, "source_fetch_timeout", "获取远程源超时，请稍后重试");
}

/**
 * Fetch remote bytes with SSRF protection, manual redirect validation, an
 * overall timeout (12s by default) and a 1 MiB body cap. Callers that expect
 * images or other binary payloads should use this instead of safeFetchText so
 * decoding only happens after the appropriate payload extraction.
 * Throws HttpError with a readable Chinese message; never includes the
 * upstream URL in the message.
 */
export async function safeFetchBytes(
  input: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchBytesResult> {
  const maxBytes = options.maxBytes ?? MAX_FETCH_BYTES;
  const timeoutMs = options.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = await assertSafeUrl(input, options.httpsOnly);
    let redirects = 0;
    for (;;) {
      if (isAborted(controller.signal)) throw timeoutError();
      options.validateUrl?.(new URL(current.href));
      let response: Response;
      try {
        response = await fetch(current.toString(), {
          method: "GET",
          headers: {
            "user-agent": userAgent,
            accept:
              "application/vnd.apple.mpegurl, application/x-mpegURL, audio/mpegurl, audio/x-mpegurl, text/plain;q=0.9, */*;q=0.5",
          },
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (isAborted(controller.signal)) throw timeoutError();
        throw new HttpError(502, "source_fetch_failed", "无法获取远程源，请检查地址或稍后重试");
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
        if (!location) {
          throw new HttpError(502, "source_fetch_failed", `远程源站返回了无法处理的状态（HTTP ${response.status}）`);
        }
        if (redirects >= maxRedirects) {
          throw new HttpError(502, "too_many_redirects", "远程源重定向次数过多，已停止获取");
        }
        let nextRaw: string;
        try {
          nextRaw = new URL(location, current).toString();
        } catch {
          throw new HttpError(502, "source_fetch_failed", "远程源返回了无效的重定向地址");
        }
        // Each redirect hop is validated again (including DoH for new hosts).
        current = await assertSafeUrl(nextRaw, options.httpsOnly);
        redirects += 1;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
        throw new HttpError(502, "source_fetch_failed", `远程源站返回 HTTP ${response.status}，获取失败`);
      }
      const lengthHeader = response.headers.get("content-length");
      if (lengthHeader && /^\d+$/.test(lengthHeader.trim())) {
        const declared = Number(lengthHeader.trim());
        if (declared > maxBytes) {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          throw new HttpError(413, "playlist_too_large", "远程源内容超过 1 MiB 限制");
        }
      }
      const contentType = response.headers.get("content-type") || undefined;
      const bytes = await readBytesBounded(response, maxBytes, controller.signal);
      const result: SafeFetchBytesResult = {
        bytes,
        finalUrl: current.toString(),
      };
      if (contentType) result.contentType = contentType;
      return result;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isAborted(controller.signal)) throw timeoutError();
    throw new HttpError(502, "source_fetch_failed", "无法获取远程源，请检查地址或稍后重试");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a remote playlist text with SSRF protection, manual redirect
 * validation, an overall timeout (12s by default) and a 1 MiB body cap.
 * Throws HttpError with a readable Chinese message; never includes the
 * upstream URL in the message.
 */
export async function safeFetchText(
  input: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const fetched = await safeFetchBytes(input, options);
  const decoded = decodeRemoteText(fetched.bytes, fetched.contentType);
  const result: SafeFetchResult = {
    text: decoded.text,
    finalUrl: fetched.finalUrl,
    encoding: decoded.encoding,
  };
  if (fetched.contentType) result.contentType = fetched.contentType;
  return result;
}

/** Convenience alias. */
export const safeFetch = safeFetchText;

/** Read just the prefix of one media segment, even if an origin ignores Range. */
export async function safeFetchSample(input: string): Promise<Uint8Array> {
  const target = await assertSafeUrl(input, true);
  if (target.port) throw unsafeUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(target.href, {
      headers: { Range: "bytes=0-4095", "accept-encoding": "identity" },
      redirect: "manual", signal: controller.signal,
    });
    if (![200, 206].includes(response.status) || !response.body) {
      await response.body?.cancel();
      throw new HttpError(502, "sample_failed", "无法读取首分片，HTTP " + response.status);
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(4096);
    let offset = 0;
    try {
      while (offset < bytes.length) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = value.subarray(0, bytes.length - offset);
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    return bytes.subarray(0, offset);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (controller.signal.aborted) throw timeoutError();
    throw new HttpError(502, "sample_failed", "首分片读取失败");
  } finally {
    clearTimeout(timer);
  }
}
