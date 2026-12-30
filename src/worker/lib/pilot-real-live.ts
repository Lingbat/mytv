import { DEFAULT_SOURCE_M3U } from "../../data/default-source";
import { sha256Hex } from "./crypto";
import {
  PILOT_PROVIDER_ID,
  PILOT_PROVIDER_REVISION,
  PILOT_SCOPE,
  type PilotResolvedCatalogEntry,
} from "./pilot-catalog";

export const PILOT_REAL_LIVE_CHANNEL = "live" as const;
export const PILOT_REAL_LIVE_ENGINE = "mse" as const;
export const PILOT_REAL_LIVE_FORMAT = "hls" as const;

/**
 * Fixed pre-registration pins for pilot/r1/general real live validation.
 *
 * Only channel labels and SHA-256 digests are stored here. Media addresses are
 * derived at runtime from src/data/default-source.ts and never copied back
 * into this module, logs, error bodies, or the lease database.
 */
export const PILOT_REAL_LIVE_PINS = [
  {
    itemId: "cgtn",
    channelName: "CGTN",
    providerRevision: "r1",
    sha256: "9c1b5696129707a48236cffd6ad75657b7290bc3060433bda9c7675d68665c43",
  },
  {
    itemId: "cgtn_documentary",
    channelName: "CGTN Documentary",
    providerRevision: "r1",
    sha256: "00c102f0e971aeebc1fbe64e847858fce394c54ce78c0351358b149cddb44e61",
  },
  {
    itemId: "zhejiang_tv",
    channelName: "浙江卫视",
    providerRevision: "r1",
    sha256: "bebfc41a017eb07e31759c1c29b643a6059e7fe07dc214c3fa51b5d91e88803d",
  },
  {
    itemId: "zhejiang_intl",
    channelName: "浙江国际",
    providerRevision: "r1",
    sha256: "d5a2abf23b8ecb5fdd9733f9cd432c1cd6a2fb03b5d3f769e02e62ef9739cec4",
  },
  {
    itemId: "zhijiang_doc",
    channelName: "之江纪录",
    providerRevision: "r1",
    sha256: "0f4ecc63dfa43ccfc07e18129f6b79a04660c409679ef143c57a68a463dfa2f3",
  },
] as const;

export type PilotRealLiveItemId = (typeof PILOT_REAL_LIVE_PINS)[number]["itemId"];
export type PilotRealLivePin = (typeof PILOT_REAL_LIVE_PINS)[number];

export const PILOT_REAL_LIVE_ITEM_IDS: readonly PilotRealLiveItemId[] =
  PILOT_REAL_LIVE_PINS.map((pin) => pin.itemId);

const PIN_BY_ITEM_ID = new Map<string, PilotRealLivePin>(
  PILOT_REAL_LIVE_PINS.map((pin) => [pin.itemId, pin]),
);

export type PilotRealLiveFailure =
  | "unknown_item"
  | "revision_mismatch"
  | "source_unavailable"
  | "source_changed";

export interface PilotRealLiveEntry extends PilotResolvedCatalogEntry {
  readonly source: "real-live";
  readonly itemId: PilotRealLiveItemId;
  readonly channel: typeof PILOT_REAL_LIVE_CHANNEL;
  readonly engine: typeof PILOT_REAL_LIVE_ENGINE;
  readonly format: typeof PILOT_REAL_LIVE_FORMAT;
  readonly providerId: typeof PILOT_PROVIDER_ID;
  readonly providerRevision: typeof PILOT_PROVIDER_REVISION;
  readonly scope: typeof PILOT_SCOPE;
}

export type PilotRealLiveResolution =
  | { readonly ok: true; readonly entry: PilotRealLiveEntry }
  | { readonly ok: false; readonly reason: PilotRealLiveFailure };

export interface PilotRealLiveResolveOptions {
  readonly source?: string;
  readonly revision?: string;
}

export type PilotRealLiveConfigValidation =
  | { readonly ok: true; readonly itemId: PilotRealLiveItemId }
  | {
      readonly ok: false;
      readonly reason: "invalid_item" | "live_channel_required" | PilotRealLiveFailure;
    };

function isForbiddenLiteralHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "localhost." ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const octets = host.split(".").map(Number);
    if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
    const [first, second] = octets;
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 198 && (second === 18 || second === 19)) ||
      first >= 224
    );
  }

  if (host.startsWith("[") && host.endsWith("]")) {
    const address = host.slice(1, -1);
    return (
      address === "::" ||
      address === "::1" ||
      address.startsWith("fc") ||
      address.startsWith("fd") ||
      /^fe[89ab]/.test(address) ||
      address.startsWith("::ffff:")
    );
  }

  return false;
}

function parseAnonymousHttpsUrl(raw: string): URL | null {
  if (!raw || raw.length > 4096 || raw !== raw.trim()) return null;
  if (/[\u0000-\u001f\u007f\\?#]/.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host.startsWith(".") || host.endsWith(".") || host.includes("..") || host.includes("%")) {
    return null;
  }
  if (isForbiddenLiteralHost(host)) return null;
  return parsed;
}

/**
 * Collect the first anonymous, fragment-free, queryless HTTPS URL for each
 * exact EXTINF channel label, matching the pre-registered channel selector.
 */
function selectFirstPinnedTargets(source: string): Map<string, { raw: string; parsed: URL }> {
  const selected = new Map<string, { raw: string; parsed: URL }>();
  let currentChannel: string | null = null;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#EXTINF:")) {
      const comma = line.lastIndexOf(",");
      currentChannel = comma === -1 ? null : line.slice(comma + 1).trim() || null;
      continue;
    }
    if (!line || line.startsWith("#") || currentChannel === null || selected.has(currentChannel)) {
      continue;
    }
    const parsed = parseAnonymousHttpsUrl(line);
    if (parsed) selected.set(currentChannel, { raw: line, parsed });
  }
  return selected;
}

export function parsePilotRealLiveItemId(raw: unknown): PilotRealLiveItemId | null {
  if (typeof raw !== "string" || !raw || raw !== raw.trim()) return null;
  return PIN_BY_ITEM_ID.has(raw) ? (raw as PilotRealLiveItemId) : null;
}

export function isPilotRealLiveChannelSelection(
  raw: string | readonly string[] | undefined,
): boolean {
  const values = (typeof raw === "string" ? raw.split(",") : raw ?? [])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
  return values.length === 1 && values[0] === PILOT_REAL_LIVE_CHANNEL;
}

export async function resolvePilotRealLiveEntry(
  rawItemId: string,
  options: PilotRealLiveResolveOptions = {},
): Promise<PilotRealLiveResolution> {
  const itemId = parsePilotRealLiveItemId(rawItemId);
  if (!itemId) return { ok: false, reason: "unknown_item" };
  const pin = PIN_BY_ITEM_ID.get(itemId)!;
  const revision = options.revision ?? PILOT_PROVIDER_REVISION;
  if (revision !== pin.providerRevision || revision !== PILOT_PROVIDER_REVISION) {
    return { ok: false, reason: "revision_mismatch" };
  }

  const source = options.source ?? DEFAULT_SOURCE_M3U;
  if (typeof source !== "string" || !source) {
    return { ok: false, reason: "source_unavailable" };
  }
  const selected = selectFirstPinnedTargets(source).get(pin.channelName);
  if (!selected) return { ok: false, reason: "source_unavailable" };
  const actualDigest = await sha256Hex(selected.raw);
  if (actualDigest !== pin.sha256) return { ok: false, reason: "source_changed" };

  return {
    ok: true,
    entry: {
      source: "real-live",
      providerId: PILOT_PROVIDER_ID,
      providerRevision: PILOT_PROVIDER_REVISION,
      scope: PILOT_SCOPE,
      itemId,
      channel: PILOT_REAL_LIVE_CHANNEL,
      path: selected.parsed.pathname,
      engine: PILOT_REAL_LIVE_ENGINE,
      format: PILOT_REAL_LIVE_FORMAT,
      url: selected.raw,
      mediaOrigin: selected.parsed.origin,
    },
  };
}

export async function validatePilotRealLiveConfig(
  rawItemId: unknown,
  enabledChannels: string | readonly string[] | undefined,
  options: PilotRealLiveResolveOptions = {},
): Promise<PilotRealLiveConfigValidation> {
  const itemId = parsePilotRealLiveItemId(rawItemId);
  if (!itemId) return { ok: false, reason: "invalid_item" };
  if (!isPilotRealLiveChannelSelection(enabledChannels)) {
    return { ok: false, reason: "live_channel_required" };
  }
  const resolved = await resolvePilotRealLiveEntry(itemId, options);
  if (!resolved.ok) return resolved;
  return { ok: true, itemId };
}
