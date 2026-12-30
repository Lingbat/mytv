// Isolated local music metadata lookup for the 0.17.1 direct pilot.
// Production entry points never import this module. It has no outbound I/O.
import { createHash } from "node:crypto";

export const MUSIC_METADATA_SCHEMA = "mytv.pilot-music-metadata.v1";
export const MUSIC_METADATA_ENABLED_ENV = "MYTV_PILOT_MUSIC_METADATA";

const STABLE_TRACK_ID_PATTERN = /^mu_[0-9a-f]{32}$/;
const PLATFORM_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const PLATFORM_TRACK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,512}$/;
const QUALITY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const TRACK_PROTOCOLS = new Set(["lx", "musicfree"]);
const ALLOWED_REQUEST_KEYS = new Set(["trackId"]);
const ALLOWED_OPTION_KEYS = new Set(["enabled", "catalog"]);
const TRACK_FIELDS = Object.freeze([
  "id",
  "protocol",
  "platform",
  "trackId",
  "title",
  "artist",
  "album",
  "artwork",
  "durationMs",
  "qualities",
]);
const MAX_CATALOG_ENTRIES = 64;
const MAX_TEXT_LENGTH = 512;
const MAX_QUALITIES = 12;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export class MusicMetadataError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "MusicMetadataError";
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new MusicMetadataError(status, code, message);
}

function invalidRequest() {
  fail(400, "invalid_music_metadata_request", "音乐元数据请求无效");
}

function invalidOptions() {
  fail(400, "invalid_music_metadata_options", "音乐元数据试点参数无效");
}

function invalidCatalog() {
  fail(500, "invalid_music_metadata_catalog", "合成音乐目录无效");
}

function disabled() {
  fail(403, "music_metadata_disabled", "音乐元数据试点未启用");
}

function notFound() {
  fail(404, "music_track_not_found", "音乐曲目不存在");
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownDataDescriptor(record, key) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) return null;
  if (!Object.prototype.hasOwnProperty.call(descriptor, "value")) return undefined;
  return descriptor;
}

function validateAllowedKeys(record, allowed, onInvalid) {
  const keys = Reflect.ownKeys(record);
  for (const key of keys) {
    if (typeof key !== "string" || !allowed.has(key)) onInvalid();
    if (!ownDataDescriptor(record, key)) onInvalid();
  }
}

function singleLine(value, maxLength) {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function validateProtocol(value) {
  if (typeof value !== "string" || !TRACK_PROTOCOLS.has(value)) invalidCatalog();
  return value;
}

function validatePlatform(value) {
  if (typeof value !== "string" || !PLATFORM_PATTERN.test(value)) invalidCatalog();
  return value;
}

function validatePlatformTrackId(value) {
  if (typeof value !== "string" || !PLATFORM_TRACK_ID_PATTERN.test(value)) invalidCatalog();
  return value;
}

export function stableMusicTrackId(protocol, platform, platformId) {
  const normalizedProtocol = validateProtocol(protocol);
  const normalizedPlatform = validatePlatform(platform);
  const normalizedPlatformId = validatePlatformTrackId(platformId);
  const digest = createHash("sha256")
    .update(JSON.stringify([normalizedProtocol, normalizedPlatform, normalizedPlatformId]), "utf8")
    .digest("hex");
  return `mu_${digest.slice(0, 32)}`;
}

function optionalTextField(record, key) {
  const descriptor = ownDataDescriptor(record, key);
  if (descriptor === null) return "";
  if (descriptor === undefined || typeof descriptor.value !== "string") invalidCatalog();
  return singleLine(descriptor.value, MAX_TEXT_LENGTH);
}

function normalizeQualitiesValue(raw) {
  if (raw === undefined) return [];
  const source = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
  if (!source) invalidCatalog();
  const out = [];
  const seen = new Set();
  for (const item of source) {
    if (typeof item !== "string") invalidCatalog();
    const value = item.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 64);
    if (!value || !QUALITY_PATTERN.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_QUALITIES) break;
  }
  return out;
}

function optionalDurationMs(record) {
  const descriptor = ownDataDescriptor(record, "durationMs");
  if (descriptor === null) return 0;
  if (
    descriptor === undefined
    || typeof descriptor.value !== "number"
    || !Number.isFinite(descriptor.value)
    || descriptor.value < 0
  ) {
    invalidCatalog();
  }
  return Math.min(Math.round(descriptor.value), MAX_DURATION_MS);
}

function projectCatalogTrack(record) {
  if (!isPlainRecord(record)) invalidCatalog();

  const protocolDescriptor = ownDataDescriptor(record, "protocol");
  const platformDescriptor = ownDataDescriptor(record, "platform");
  const platformIdDescriptor = ownDataDescriptor(record, "trackId");
  const idDescriptor = ownDataDescriptor(record, "id");
  for (const descriptor of [
    protocolDescriptor,
    platformDescriptor,
    platformIdDescriptor,
    idDescriptor,
  ]) {
    if (descriptor === null || descriptor === undefined) invalidCatalog();
  }

  const protocol = validateProtocol(protocolDescriptor.value);
  const platform = validatePlatform(platformDescriptor.value);
  const platformTrackId = validatePlatformTrackId(platformIdDescriptor.value);
  const expectedId = stableMusicTrackId(protocol, platform, platformTrackId);
  if (typeof idDescriptor.value !== "string" || idDescriptor.value !== expectedId) {
    invalidCatalog();
  }

  const qualitiesDescriptor = ownDataDescriptor(record, "qualities");
  if (qualitiesDescriptor === undefined) invalidCatalog();
  const qualities = normalizeQualitiesValue(qualitiesDescriptor?.value);

  return Object.freeze({
    id: expectedId,
    protocol,
    platform,
    trackId: platformTrackId,
    title: optionalTextField(record, "title"),
    artist: optionalTextField(record, "artist"),
    album: optionalTextField(record, "album"),
    // This isolated contract never emits artwork addresses or any other address.
    artwork: "",
    durationMs: optionalDurationMs(record),
    qualities: Object.freeze(qualities),
  });
}

function cloneTrack(track) {
  return Object.freeze({
    id: track.id,
    protocol: track.protocol,
    platform: track.platform,
    trackId: track.trackId,
    title: track.title,
    artist: track.artist,
    album: track.album,
    artwork: track.artwork,
    durationMs: track.durationMs,
    qualities: Object.freeze([...track.qualities]),
  });
}

function syntheticRecord(protocol, platform, trackId, title, artist, album, qualities) {
  return {
    id: stableMusicTrackId(protocol, platform, trackId),
    protocol,
    platform,
    trackId,
    title,
    artist,
    album,
    artwork: "",
    durationMs: 12000,
    qualities,
  };
}

const RAW_SYNTHETIC_CATALOG = Object.freeze([
  syntheticRecord(
    "lx",
    "pilot-lx",
    "synthetic-track-lx-1",
    "合成曲目 一",
    "合成歌手",
    "合成专辑 一",
    ["auto", "pcm"],
  ),
  syntheticRecord(
    "musicfree",
    "pilot-musicfree",
    "synthetic-track-mf-1",
    "合成曲目 二",
    "合成歌手",
    "合成专辑 二",
    ["auto"],
  ),
]);

export const SYNTHETIC_MUSIC_CATALOG = Object.freeze(
  RAW_SYNTHETIC_CATALOG.map((record) => cloneTrack(projectCatalogTrack(record))),
);

function validateOptions(options) {
  if (!isPlainRecord(options)) invalidOptions();
  validateAllowedKeys(options, ALLOWED_OPTION_KEYS, invalidOptions);

  const enabledDescriptor = ownDataDescriptor(options, "enabled");
  let enabled = false;
  if (enabledDescriptor !== null) {
    if (enabledDescriptor === undefined || typeof enabledDescriptor.value !== "boolean") {
      invalidOptions();
    }
    enabled = enabledDescriptor.value;
  }

  const catalogDescriptor = ownDataDescriptor(options, "catalog");
  let rawCatalog = RAW_SYNTHETIC_CATALOG;
  if (catalogDescriptor !== null) {
    if (catalogDescriptor === undefined || !Array.isArray(catalogDescriptor.value)) {
      invalidOptions();
    }
    rawCatalog = catalogDescriptor.value;
  }
  if (rawCatalog.length > MAX_CATALOG_ENTRIES) invalidOptions();

  const index = new Map();
  for (const record of rawCatalog) {
    const track = projectCatalogTrack(record);
    if (index.has(track.id)) invalidCatalog();
    index.set(track.id, track);
  }
  return { enabled, index };
}

function validateLookupRequest(request) {
  if (!isPlainRecord(request)) invalidRequest();
  validateAllowedKeys(request, ALLOWED_REQUEST_KEYS, invalidRequest);
  const descriptor = ownDataDescriptor(request, "trackId");
  if (
    !descriptor
    || descriptor === undefined
    || typeof descriptor.value !== "string"
    || !STABLE_TRACK_ID_PATTERN.test(descriptor.value)
  ) {
    invalidRequest();
  }
  return descriptor.value;
}

export function musicMetadataConfigFromEnv(env = process.env) {
  const value = env && typeof env === "object" ? env[MUSIC_METADATA_ENABLED_ENV] : undefined;
  return Object.freeze({ enabled: value === "1" });
}

export function createMusicMetadataPilot(options = {}) {
  if (!isPlainRecord(options)) invalidOptions();
  const { enabled, index } = validateOptions(options);

  return Object.freeze({
    schema: MUSIC_METADATA_SCHEMA,
    enabled,
    lookup(request) {
      if (!enabled) disabled();
      const trackId = validateLookupRequest(request);
      const track = index.get(trackId);
      if (!track) notFound();
      return cloneTrack(track);
    },
  });
}

export const MUSIC_METADATA_TRACK_FIELDS = TRACK_FIELDS;
