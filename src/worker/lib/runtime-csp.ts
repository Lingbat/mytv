import {
  MAX_DYNAMIC_SOURCES,
  MAX_MEDIA_HOSTS_PER_SOURCE,
  normalizeMediaHost,
} from "./vod-registry";

/** Same baseline as public/_headers, used only when an HTML response has no CSP. */
export const RUNTIME_CSP_BASELINE =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export const RUNTIME_CSP_MAX_ORIGINS = MAX_DYNAMIC_SOURCES * MAX_MEDIA_HOSTS_PER_SOURCE;

/**
 * Validate one stored media host and turn it into an exact HTTPS origin.
 * Invalid, wildcard, private-network and non-canonical values are ignored.
 */
export function normalizeRuntimeCspOrigin(host: unknown): string | null {
  if (
    typeof host !== "string"
    || !host
    || host.length > 260
    || host !== host.trim()
    || host.includes(":")
    || /\s|[\u0000-\u001f\u007f]/.test(host)
  ) {
    return null;
  }
  try {
    return `https://${normalizeMediaHost(host)}`;
  } catch {
    return null;
  }
}

function injectDirective(
  policy: string,
  directive: "media-src" | "connect-src",
  defaults: string,
  origins: readonly string[],
): string {
  let found = false;
  const pattern = new RegExp(`(^|;)(\\s*)${directive}(?=\\s|;|$)([^;]*)`, "gi");
  const updated = policy.replace(pattern, (match, separator: string, space: string, value: string) => {
    found = true;
    const existing = value.trim();
    const tokens = existing ? existing.split(/\s+/) : [];
    const seen = new Set(tokens.map(token => token.toLowerCase()));
    const additions = origins.filter(origin => !seen.has(origin.toLowerCase()));
    if (additions.length === 0) return match;
    return `${separator}${space}${directive} ${existing ? `${existing} ` : `${defaults} `}${additions.join(" ")}`;
  });
  if (found) return updated;
  const prefix = updated.trimEnd();
  const separator = prefix ? (prefix.endsWith(";") ? " " : "; ") : "";
  return `${prefix}${separator}${directive} ${defaults} ${origins.join(" ")}`;
}

/**
 * Add exact runtime strict-direct origins to media-src and connect-src while
 * preserving every other directive and every existing build-time source.
 */
export function withRuntimeStrictDirectCsp(
  existingCsp: string | null | undefined,
  hosts: readonly unknown[],
): string {
  const base = typeof existingCsp === "string" && existingCsp.trim()
    ? existingCsp
    : RUNTIME_CSP_BASELINE;
  const origins: string[] = [];
  for (const host of Array.isArray(hosts) ? hosts : []) {
    if (origins.length >= RUNTIME_CSP_MAX_ORIGINS) break;
    const origin = normalizeRuntimeCspOrigin(host);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  if (origins.length === 0) return base;
  const withMedia = injectDirective(base, "media-src", "'self' blob:", origins);
  return injectDirective(withMedia, "connect-src", "'self'", origins);
}
