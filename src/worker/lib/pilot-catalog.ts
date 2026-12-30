import type { ProviderDescriptor } from "./playback-v2";

export const PILOT_PROVIDER_ID = "pilot";
export const PILOT_PROVIDER_REVISION = "r1";
export const PILOT_SCOPE = "general";
export const PILOT_CHANNELS = ["live", "vod", "music", "radio"] as const;

export type PilotChannel = (typeof PILOT_CHANNELS)[number];
export type PilotEngine = "html-media" | "mse";
export type PilotFormat = "progressive" | "hls";

export interface PilotCatalogEntry {
  readonly itemId: string;
  readonly channel: PilotChannel | null;
  readonly path: string;
  readonly engine: PilotEngine;
  readonly format: PilotFormat;
}

export type PilotCatalogSource = "synthetic" | "real-live";

export interface PilotResolvedCatalogEntry extends PilotCatalogEntry {
  readonly source: PilotCatalogSource;
  readonly url: string;
  readonly mediaOrigin: string;
}

function channelEntries(
  channel: PilotChannel,
  extension: "m3u8" | "wav",
  engine: PilotEngine,
  format: PilotFormat,
): PilotCatalogEntry[] {
  return [1, 2].map((index) => {
    const itemId = `${channel}-${index}`;
    return { itemId, channel, path: `/${itemId}.${extension}`, engine, format };
  });
}

export const PILOT_CATALOG: readonly PilotCatalogEntry[] = [
  { itemId: "audio", channel: null, path: "/tone.wav", engine: "html-media", format: "progressive" },
  { itemId: "video", channel: null, path: "/master.m3u8", engine: "mse", format: "hls" },
  ...channelEntries("live", "m3u8", "mse", "hls"),
  ...channelEntries("vod", "m3u8", "mse", "hls"),
  ...channelEntries("music", "wav", "html-media", "progressive"),
  ...channelEntries("radio", "wav", "html-media", "progressive"),
];

const PILOT_BY_ITEM_ID = new Map(PILOT_CATALOG.map((entry) => [entry.itemId, entry]));

export const PILOT_PROVIDER: ProviderDescriptor = {
  providerId: PILOT_PROVIDER_ID,
  runtime: "synthetic",
  revision: PILOT_PROVIDER_REVISION,
  operations: ["inspect", "browse", "search", "detail", "resolve"],
  delivery: ["web-direct"],
  mediaPolicies: ["strict-direct"],
};

export function getPilotEntry(itemId: string): PilotCatalogEntry | undefined {
  return PILOT_BY_ITEM_ID.get(itemId);
}

export function parsePilotChannels(
  raw: string | readonly string[] | undefined = [],
): readonly PilotChannel[] {
  const requested = new Set(
    (typeof raw === "string" ? raw.split(",") : raw)
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter(Boolean),
  );
  return PILOT_CHANNELS.filter((channel) => requested.has(channel));
}

export function isPilotChannelEnabled(
  entry: PilotCatalogEntry,
  enabledChannels: readonly string[],
): boolean {
  return entry.channel === null || enabledChannels.includes(entry.channel);
}
