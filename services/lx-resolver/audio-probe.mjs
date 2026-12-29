/**
 * Resolver 音频信息探测的纯解析工具。
 *
 * 本模块不做网络请求，只处理已经按上限读取的字节样本或 HLS 清单文本。
 * 所有对外的数值字段都必须是有限、非负且有界的安全整数，否则归一为 null。
 */

export const AUDIO_PROBE_SAMPLE_BYTES = 128 * 1024;
export const HLS_MANIFEST_MAX_BYTES = 256 * 1024;
export const HLS_MIME = "application/vnd.apple.mpegurl";

const MAX_BITRATE_KBPS = 2_000_000;
const MAX_SAMPLE_RATE_HZ = 1_000_000;
const MAX_BIT_DEPTH = 64;
const MAX_CHANNELS = 64;
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_SIZE_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_CODEC_CHARS = 128;
const MAX_PROBE_SOURCE_CHARS = 64;
const HLS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const MPEG1_BITRATES = {
  // MPEG header layer bits: 3=Layer I, 2=Layer II, 1=Layer III.
  3: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
};
const MPEG2_BITRATES = {
  3: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  1: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000];
const MPEG2_SAMPLE_RATES = [22050, 24000, 16000];
const MPEG25_SAMPLE_RATES = [11025, 12000, 8000];

const MIME_ALIASES = new Map([
  ["audio/mpeg", "audio/mpeg"],
  ["audio/mp3", "audio/mpeg"],
  ["audio/x-mpeg", "audio/mpeg"],
  ["audio/x-mp3", "audio/mpeg"],
  ["audio/mpeg3", "audio/mpeg"],
  ["audio/x-mpeg-3", "audio/mpeg"],
  ["audio/flac", "audio/flac"],
  ["audio/x-flac", "audio/flac"],
  ["audio/mp4", "audio/mp4"],
  ["audio/m4a", "audio/mp4"],
  ["audio/x-m4a", "audio/mp4"],
  ["audio/mp4a-latm", "audio/mp4"],
  ["audio/aac", "audio/aac"],
  ["audio/x-aac", "audio/aac"],
  ["audio/aacp", "audio/aac"],
  ["audio/wav", "audio/wav"],
  ["audio/x-wav", "audio/wav"],
  ["audio/wave", "audio/wav"],
  ["audio/vnd.wave", "audio/wav"],
  ["audio/ogg", "audio/ogg"],
  ["application/ogg", "audio/ogg"],
  ["audio/vorbis", "audio/ogg"],
  [HLS_MIME, HLS_MIME],
  ["application/x-mpegurl", HLS_MIME],
  ["application/mpegurl", HLS_MIME],
  ["audio/mpegurl", HLS_MIME],
  ["audio/x-mpegurl", HLS_MIME],
]);

function boundedInteger(value, max, min = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (!Number.isSafeInteger(rounded) || rounded < min || rounded > max) return null;
  return rounded;
}

function boundedPositive(value, max) {
  return boundedInteger(value, max, 1);
}

function boundedNonNegative(value, max) {
  return boundedInteger(value, max, 0);
}

function boundedText(value, maxChars) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxChars);
}

function ascii(bytes, offset, length) {
  if (!bytes || offset < 0 || offset + length > bytes.length) return "";
  let out = "";
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function startsWithAscii(bytes, offset, text) {
  if (!bytes || offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function readU16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32BE(bytes, offset) {
  return (
    bytes[offset] * 0x1000000
    + (bytes[offset + 1] << 16)
    + (bytes[offset + 2] << 8)
    + bytes[offset + 3]
  );
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes, offset) {
  return (
    bytes[offset]
    + (bytes[offset + 1] << 8)
    + (bytes[offset + 2] << 16)
    + bytes[offset + 3] * 0x1000000
  );
}

function readI32LE(bytes, offset) {
  const value = readU32LE(bytes, offset);
  return value > 0x7fffffff ? value - 0x100000000 : value;
}

function readU64BE(bytes, offset) {
  const high = readU32BE(bytes, offset);
  const low = readU32BE(bytes, offset + 4);
  const value = high * 0x100000000 + low;
  return Number.isSafeInteger(value) ? value : null;
}

export function normalizeAudioMime(rawContentType = "") {
  const raw = String(rawContentType || "").split(";")[0].trim().toLowerCase();
  if (!raw) return "application/octet-stream";
  return MIME_ALIASES.get(raw) || raw.slice(0, 100);
}

function codecFromContentType(rawContentType = "") {
  const match = /(?:^|;)\s*codecs\s*=\s*"?([^";]+)"?/i.exec(String(rawContentType || ""));
  if (!match) return "";
  const value = boundedText(match[1], MAX_CODEC_CHARS);
  if (!value) return "";
  const normalized = value.toLowerCase();
  if (normalized === "opus" || normalized.startsWith("opus.")) return "opus";
  if (normalized === "vorbis" || normalized.startsWith("vorbis.")) return "vorbis";
  if (normalized === "mp4a.40.2" || normalized.startsWith("mp4a.40.")) return "aac";
  if (normalized === "mp3" || normalized === "mp4a.6b" || normalized === "mp4a.69") return "mp3";
  return value;
}

function fallbackCodecForMime(mime) {
  if (mime === "audio/mpeg") return "mp3";
  if (mime === "audio/flac") return "flac";
  if (mime === "audio/aac") return "aac";
  if (mime === "audio/wav") return "pcm";
  return "";
}

export function parseContentRange(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const match = /^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i.exec(text);
  if (!match) return null;
  const start = match[1] === undefined ? null : boundedNonNegative(Number(match[1]), MAX_FILE_SIZE_BYTES);
  const end = match[2] === undefined ? null : boundedNonNegative(Number(match[2]), MAX_FILE_SIZE_BYTES);
  const total = match[3] === "*" ? null : boundedNonNegative(Number(match[3]), MAX_FILE_SIZE_BYTES);
  return { start, end, total };
}

export function inferAudioFileSize({ status, contentRange, contentLength }) {
  const parsedRange = parseContentRange(contentRange);
  if (parsedRange && parsedRange.total !== null) return parsedRange.total;
  if (Number(status) !== 200) return null;
  const rawLength = String(contentLength ?? "").trim();
  if (!/^\d+$/.test(rawLength)) return null;
  return boundedNonNegative(Number(rawLength), MAX_FILE_SIZE_BYTES);
}

function parseMp3(bytes) {
  const len = bytes.length;
  let scanFrom = 0;
  let sawId3 = false;
  if (len >= 10 && startsWithAscii(bytes, 0, "ID3")) {
    sawId3 = true;
    const version = bytes[3];
    const flags = bytes[5];
    const syncSafe = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
    const validSyncSafe = (bytes[6] & 0x80) === 0 && (bytes[7] & 0x80) === 0 && (bytes[8] & 0x80) === 0 && (bytes[9] & 0x80) === 0;
    const footer = version === 4 && (flags & 0x10) ? 10 : 0;
    scanFrom = 10 + (validSyncSafe ? syncSafe : 0) + footer;
  }
  if (scanFrom < len) {
    for (let i = scanFrom; i + 4 <= len; i += 1) {
      const b0 = bytes[i];
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
      const versionBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      if (versionBits === 1 || layerBits === 0) continue;
      const bitrateIndex = (b2 >> 4) & 0x0f;
      const sampleRateIndex = (b2 >> 2) & 0x03;
      if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) continue;
      const table = versionBits === 3 ? MPEG1_BITRATES : MPEG2_BITRATES;
      const bitrateKbps = table[layerBits]?.[bitrateIndex];
      if (!bitrateKbps) continue;
      const rates = versionBits === 3
        ? MPEG1_SAMPLE_RATES
        : (versionBits === 2 ? MPEG2_SAMPLE_RATES : MPEG25_SAMPLE_RATES);
      const sampleRateHz = rates[sampleRateIndex];
      if (!sampleRateHz) continue;
      const channelMode = (b3 >> 6) & 0x03;
      return {
        mime: "audio/mpeg",
        codec: "mp3",
        bitrateKbps: boundedPositive(bitrateKbps, MAX_BITRATE_KBPS),
        sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
        bitDepth: null,
        channels: boundedPositive(channelMode === 3 ? 1 : 2, MAX_CHANNELS),
        durationMs: null,
        probeSource: "mp3",
      };
    }
  }
  if (sawId3) {
    return {
      mime: "audio/mpeg",
      codec: "mp3",
      bitrateKbps: null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      durationMs: null,
      probeSource: "mp3",
    };
  }
  return null;
}

function parseAdts(bytes) {
  if (bytes.length < 7) return null;
  for (let i = 0; i + 7 <= bytes.length; i += 1) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    if (b0 !== 0xff || (b1 & 0xf6) !== 0xf0) continue;
    const b2 = bytes[i + 2];
    const b3 = bytes[i + 3];
    const b4 = bytes[i + 4];
    const b5 = bytes[i + 5];
    const sampleRateIndex = (b2 >> 2) & 0x0f;
    const sampleRateHz = ADTS_SAMPLE_RATES[sampleRateIndex];
    if (!sampleRateHz) continue;
    const channelConfig = ((b2 & 0x01) << 2) | ((b3 >> 6) & 0x03);
    const frameLength = ((b3 & 0x03) << 11) | (b4 << 3) | ((b5 >> 5) & 0x07);
    if (frameLength < 7) continue;
    const channels = channelConfig === 0
      ? null
      : (channelConfig === 7 ? 8 : channelConfig);
    return {
      mime: "audio/aac",
      codec: "aac",
      bitrateKbps: null,
      sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
      bitDepth: null,
      channels: boundedPositive(channels, MAX_CHANNELS),
      durationMs: null,
      probeSource: "adts",
    };
  }
  return null;
}

function parseFlac(bytes) {
  if (!startsWithAscii(bytes, 0, "fLaC")) return null;
  let pos = 4;
  let streamInfo = null;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const type = header & 0x7f;
    const isLast = (header & 0x80) !== 0;
    const length = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const payload = pos + 4;
    if (type === 0 && length >= 34 && payload + 18 <= bytes.length) {
      streamInfo = payload;
    }
    if (isLast || payload + length > bytes.length) break;
    pos = payload + length;
  }
  if (streamInfo === null) {
    return {
      mime: "audio/flac",
      codec: "flac",
      bitrateKbps: null,
      sampleRateHz: null,
      bitDepth: null,
      channels: null,
      durationMs: null,
      probeSource: "flac",
    };
  }
  const p = streamInfo;
  const sampleRate = (bytes[p + 10] << 12) | (bytes[p + 11] << 4) | (bytes[p + 12] >> 4);
  const channels = ((bytes[p + 12] >> 1) & 0x07) + 1;
  const bitDepth = (((bytes[p + 12] & 0x01) << 4) | (bytes[p + 13] >> 4)) + 1;
  const totalSamples = (
    (bytes[p + 13] & 0x0f) * 0x100000000
    + bytes[p + 14] * 0x1000000
    + (bytes[p + 15] << 16)
    + (bytes[p + 16] << 8)
    + bytes[p + 17]
  );
  const durationMs = sampleRate > 0 && totalSamples > 0
    ? boundedPositive((totalSamples * 1000) / sampleRate, MAX_DURATION_MS)
    : null;
  return {
    mime: "audio/flac",
    codec: "flac",
    bitrateKbps: null,
    sampleRateHz: boundedPositive(sampleRate, MAX_SAMPLE_RATE_HZ),
    bitDepth: boundedPositive(bitDepth, MAX_BIT_DEPTH),
    channels: boundedPositive(channels, MAX_CHANNELS),
    durationMs,
    probeSource: "flac",
  };
}

function parseWav(bytes) {
  if (bytes.length < 12 || !startsWithAscii(bytes, 0, "RIFF") || !startsWithAscii(bytes, 8, "WAVE")) return null;
  let pos = 12;
  let fmt = null;
  while (pos + 8 <= bytes.length) {
    const id = ascii(bytes, pos, 4);
    const chunkSize = readU32LE(bytes, pos + 4);
    const payload = pos + 8;
    if (id === "fmt " && chunkSize >= 16 && payload + 16 <= bytes.length) {
      const formatTag = readU16LE(bytes, payload);
      const channels = readU16LE(bytes, payload + 2);
      const sampleRateHz = readU32LE(bytes, payload + 4);
      const byteRate = readU32LE(bytes, payload + 8);
      const bitDepth = readU16LE(bytes, payload + 14);
      let codec = "pcm";
      if (formatTag === 3) codec = "pcm_float";
      else if (formatTag === 6) codec = "alaw";
      else if (formatTag === 7) codec = "mulaw";
      else if (formatTag !== 1 && formatTag !== 0xfffe) codec = "wav";
      const bitrateKbps = byteRate > 0
        ? boundedPositive((byteRate * 8) / 1000, MAX_BITRATE_KBPS)
        : (sampleRateHz > 0 && channels > 0 && bitDepth > 0
          ? boundedPositive((sampleRateHz * channels * bitDepth) / 1000, MAX_BITRATE_KBPS)
          : null);
      fmt = {
        mime: "audio/wav",
        codec,
        bitrateKbps,
        sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
        bitDepth: boundedPositive(bitDepth, MAX_BIT_DEPTH),
        channels: boundedPositive(channels, MAX_CHANNELS),
        durationMs: null,
        probeSource: "wav",
      };
      break;
    }
    if (chunkSize > bytes.length - payload) break;
    pos = payload + chunkSize + (chunkSize & 1);
  }
  return fmt || {
    mime: "audio/wav",
    codec: "pcm",
    bitrateKbps: null,
    sampleRateHz: null,
    bitDepth: null,
    channels: null,
    durationMs: null,
    probeSource: "wav",
  };
}

function concatUint8(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function firstOggPacket(bytes) {
  let pos = 0;
  const chunks = [];
  while (pos + 27 <= bytes.length && startsWithAscii(bytes, pos, "OggS")) {
    const pageSegments = bytes[pos + 26];
    const segmentTable = pos + 27;
    if (segmentTable + pageSegments > bytes.length) break;
    let bodySize = 0;
    let packetComplete = false;
    for (let i = 0; i < pageSegments; i += 1) {
      const lacing = bytes[segmentTable + i];
      bodySize += lacing;
      if (lacing < 255) {
        packetComplete = true;
        break;
      }
    }
    const bodyStart = segmentTable + pageSegments;
    const available = Math.min(bodySize, bytes.length - bodyStart);
    if (available <= 0) break;
    chunks.push(bytes.subarray(bodyStart, bodyStart + available));
    if (packetComplete && available === bodySize) return concatUint8(chunks);
    pos = bodyStart + bodySize;
  }
  return chunks.length ? concatUint8(chunks) : null;
}

function parseOgg(bytes) {
  if (!startsWithAscii(bytes, 0, "OggS")) return null;
  const packet = firstOggPacket(bytes);
  if (packet && packet.length >= 19 && startsWithAscii(packet, 0, "OpusHead")) {
    const channels = packet[9];
    const inputRate = readU32LE(packet, 12);
    return {
      mime: "audio/ogg",
      codec: "opus",
      bitrateKbps: null,
      sampleRateHz: boundedPositive(inputRate > 0 ? inputRate : 48000, MAX_SAMPLE_RATE_HZ),
      bitDepth: null,
      channels: boundedPositive(channels, MAX_CHANNELS),
      durationMs: null,
      probeSource: "ogg",
    };
  }
  if (packet && packet.length >= 30 && packet[0] === 1 && startsWithAscii(packet, 1, "vorbis")) {
    const channels = packet[11];
    const sampleRateHz = readU32LE(packet, 12);
    const nominalBitrate = readI32LE(packet, 20);
    return {
      mime: "audio/ogg",
      codec: "vorbis",
      bitrateKbps: nominalBitrate > 0 ? boundedPositive(nominalBitrate / 1000, MAX_BITRATE_KBPS) : null,
      sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
      bitDepth: null,
      channels: boundedPositive(channels, MAX_CHANNELS),
      durationMs: null,
      probeSource: "ogg",
    };
  }
  return {
    mime: "audio/ogg",
    codec: "",
    bitrateKbps: null,
    sampleRateHz: null,
    bitDepth: null,
    channels: null,
    durationMs: null,
    probeSource: "ogg",
  };
}

function readBoxHeader(bytes, offset, end) {
  if (offset + 8 > end) return null;
  let size = readU32BE(bytes, offset);
  const type = ascii(bytes, offset + 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = readU64BE(bytes, offset + 8);
    if (size === null) return null;
    headerSize = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isSafeInteger(size) || size < headerSize) return null;
  const boxEnd = offset + size;
  return {
    type,
    start: offset,
    size,
    headerSize,
    payloadStart: offset + headerSize,
    payloadEnd: boxEnd,
    complete: boxEnd <= end,
  };
}

function directBoxes(bytes, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    const box = readBoxHeader(bytes, pos, end);
    if (!box) break;
    boxes.push(box);
    if (!box.complete || box.size <= 0) break;
    pos = box.payloadEnd;
  }
  return boxes;
}

function findDirectBox(bytes, start, end, type) {
  return directBoxes(bytes, start, end).find((box) => box.type === type && box.complete) || null;
}

function parseEsdsDescriptor(bytes, box) {
  let objectType = null;
  let maxBitrate = null;
  let avgBitrate = null;
  let audioSpecificConfig = null;
  const readDescriptor = (pos, end) => {
    if (pos >= end) return null;
    const tag = bytes[pos];
    pos += 1;
    let size = 0;
    for (let count = 0; count < 4 && pos < end; count += 1) {
      const value = bytes[pos++];
      size = (size << 7) | (value & 0x7f);
      if ((value & 0x80) === 0) break;
    }
    if (size < 0 || pos + size > end) return null;
    return { tag, payloadStart: pos, payloadEnd: pos + size };
  };
  const walk = (start, end, depth) => {
    if (depth > 6) return;
    let pos = start;
    while (pos < end) {
      const descriptor = readDescriptor(pos, end);
      if (!descriptor) break;
      if (descriptor.tag === 0x03) {
        let p = descriptor.payloadStart;
        if (p + 3 > descriptor.payloadEnd) break;
        p += 2;
        const flags = bytes[p++];
        if (flags & 0x80) p += 2;
        if (flags & 0x40) {
          if (p >= descriptor.payloadEnd) break;
          p += 1 + bytes[p];
        }
        if (flags & 0x20) p += 2;
        if (p < descriptor.payloadEnd) walk(p, descriptor.payloadEnd, depth + 1);
      } else if (descriptor.tag === 0x04) {
        if (descriptor.payloadStart + 13 <= descriptor.payloadEnd) {
          objectType = bytes[descriptor.payloadStart];
          maxBitrate = readU32BE(bytes, descriptor.payloadStart + 5);
          avgBitrate = readU32BE(bytes, descriptor.payloadStart + 9);
          if (descriptor.payloadStart + 13 < descriptor.payloadEnd) {
            walk(descriptor.payloadStart + 13, descriptor.payloadEnd, depth + 1);
          }
        }
      } else if (descriptor.tag === 0x05) {
        audioSpecificConfig = bytes.subarray(descriptor.payloadStart, descriptor.payloadEnd);
      }
      pos = descriptor.payloadEnd;
    }
  };
  walk(box.payloadStart + 4, box.payloadEnd, 0);
  return { objectType, maxBitrate, avgBitrate, audioSpecificConfig };
}

function bitReader(bytes) {
  let bit = 0;
  return {
    read(count) {
      if (bit + count > bytes.length * 8) return null;
      let value = 0;
      for (let i = 0; i < count; i += 1) {
        const byte = bytes[bit >> 3];
        const shift = 7 - (bit & 7);
        value = (value << 1) | ((byte >> shift) & 1);
        bit += 1;
      }
      return value;
    },
    skip(count) {
      if (bit + count > bytes.length * 8) return false;
      bit += count;
      return true;
    },
  };
}

function parseAsc(bytes) {
  if (!bytes || bytes.length < 2) return { sampleRateHz: null, channels: null };
  const reader = bitReader(bytes);
  let objectType = reader.read(5);
  if (objectType === 31) {
    const extension = reader.read(6);
    if (extension !== null) objectType = 32 + extension;
  }
  const rateIndex = reader.read(4);
  let sampleRateHz = rateIndex !== null ? HLS_SAMPLE_RATES[rateIndex] : null;
  if (rateIndex === 15) {
    const explicitRate = reader.read(24);
    sampleRateHz = explicitRate ?? null;
  }
  const channelConfig = reader.read(4);
  let channels = null;
  if (channelConfig === 1) channels = 1;
  else if (channelConfig === 2) channels = 2;
  else if (channelConfig === 3) channels = 3;
  else if (channelConfig === 4) channels = 4;
  else if (channelConfig === 5) channels = 5;
  else if (channelConfig === 6) channels = 6;
  else if (channelConfig === 7) channels = 8;
  return {
    sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
    channels: boundedPositive(channels, MAX_CHANNELS),
  };
}

function findNestedEsds(bytes, start, end) {
  for (const box of directBoxes(bytes, start, end)) {
    if (!box.complete) continue;
    if (box.type === "esds") return box;
    if (box.type === "wave") {
      const nested = findNestedEsds(bytes, box.payloadStart, box.payloadEnd);
      if (nested) return nested;
    }
  }
  return null;
}

function findEmbeddedEsds(bytes, start, end) {
  for (let pos = start; pos + 8 <= end; pos += 1) {
    if (!startsWithAscii(bytes, pos + 4, "esds")) continue;
    const size = readU32BE(bytes, pos);
    if (size < 8 || pos + size > end) continue;
    return {
      type: "esds",
      start: pos,
      size,
      headerSize: 8,
      payloadStart: pos + 8,
      payloadEnd: pos + size,
      complete: true,
    };
  }
  return null;
}

function parseMp4(bytes) {
  if (bytes.length < 8) return null;
  const top = directBoxes(bytes, 0, bytes.length);
  const ftyp = top.find((box) => box.type === "ftyp" && box.complete);
  if (!ftyp) return null;
  const moov = top.find((box) => box.type === "moov" && box.complete) || null;
  let mvhd = null;
  let stsd = null;
  let trakBoxes = [];
  if (moov) {
    const moovChildren = directBoxes(bytes, moov.payloadStart, moov.payloadEnd);
    mvhd = moovChildren.find((box) => box.type === "mvhd" && box.complete) || null;
    trakBoxes = moovChildren.filter((box) => box.type === "trak" && box.complete);
  }
  const parseTrak = (trak) => {
    const mdia = findDirectBox(bytes, trak.payloadStart, trak.payloadEnd, "mdia");
    if (!mdia) return null;
    const hdlr = findDirectBox(bytes, mdia.payloadStart, mdia.payloadEnd, "hdlr");
    let handler = "";
    if (hdlr && hdlr.payloadStart + 12 <= hdlr.payloadEnd) handler = ascii(bytes, hdlr.payloadStart + 8, 4);
    const minf = findDirectBox(bytes, mdia.payloadStart, mdia.payloadEnd, "minf");
    if (!minf) return { handler, stsd: null };
    const stbl = findDirectBox(bytes, minf.payloadStart, minf.payloadEnd, "stbl");
    if (!stbl) return { handler, stsd: null };
    const localStsd = findDirectBox(bytes, stbl.payloadStart, stbl.payloadEnd, "stsd");
    return { handler, stsd: localStsd };
  };
  let chosen = null;
  for (const trak of trakBoxes) {
    const parsed = parseTrak(trak);
    if (!parsed) continue;
    if (!chosen && parsed.stsd) chosen = parsed;
    if (parsed.handler === "soun" && parsed.stsd) {
      chosen = parsed;
      break;
    }
  }
  if (chosen) stsd = chosen.stsd;
  let durationMs = null;
  if (mvhd) {
    const p = mvhd.payloadStart;
    if (p + 20 <= mvhd.payloadEnd) {
      const version = bytes[p];
      let timescale = 0;
      let duration = 0;
      if (version === 1 && p + 32 <= mvhd.payloadEnd) {
        timescale = readU32BE(bytes, p + 20);
        duration = readU64BE(bytes, p + 24) ?? 0;
      } else {
        timescale = readU32BE(bytes, p + 12);
        const rawDuration = readU32BE(bytes, p + 16);
        duration = rawDuration === 0xffffffff ? 0 : rawDuration;
      }
      if (timescale > 0 && duration > 0) {
        durationMs = boundedPositive((duration * 1000) / timescale, MAX_DURATION_MS);
      }
    }
  }
  let codec = "";
  let sampleRateHz = null;
  let channels = null;
  let bitDepth = null;
  let bitrateKbps = null;
  let probeSource = "mp4";
  if (stsd && stsd.payloadStart + 8 <= bytes.length) {
    const entryCount = readU32BE(bytes, stsd.payloadStart + 4);
    let pos = stsd.payloadStart + 8;
    const end = Math.min(stsd.payloadEnd, bytes.length);
    for (let index = 0; index < Math.min(entryCount, 16) && pos + 8 <= end; index += 1) {
      const entry = readBoxHeader(bytes, pos, end);
      if (!entry || !entry.complete) break;
      const format = entry.type.toLowerCase();
      if (format === "mp4a") codec = "aac";
      else if (format === "alac") codec = "alac";
      else if (format === "opus") codec = "opus";
      else if (format === "flac") codec = "flac";
      else if (format === "ac-3") codec = "ac3";
      else if (format === "ec-3") codec = "eac3";
      else if (format === "mp3 " || format === "mp3") codec = "mp3";
      else codec = format.trim();
      if (entry.start + 36 <= end) {
        channels = readU16BE(bytes, entry.start + 24) || null;
        const sampleSize = readU16BE(bytes, entry.start + 26);
        const sampleRateFixed = readU32BE(bytes, entry.start + 32);
        const fixedRate = sampleRateFixed / 65536;
        if (Number.isFinite(fixedRate) && fixedRate > 0) sampleRateHz = fixedRate;
        if (codec === "alac" || codec === "pcm" || codec === "lpcm") {
          bitDepth = sampleSize || null;
        }
        const sampleVersion = readU16BE(bytes, entry.start + 16);
        const childStart = entry.start + 36 + (sampleVersion === 1 ? 16 : (sampleVersion === 2 ? 36 : 0));
        const esds = findNestedEsds(bytes, Math.min(childStart, entry.payloadEnd), entry.payloadEnd)
          || findEmbeddedEsds(bytes, entry.start + 36, entry.payloadEnd);
        if (esds) {
          const esdsInfo = parseEsdsDescriptor(bytes, esds);
          if (esdsInfo.objectType === 0x69 || esdsInfo.objectType === 0x6b) codec = "mp3";
          else if ([0x40, 0x66, 0x67, 0x68].includes(esdsInfo.objectType)) codec = "aac";
          const asc = parseAsc(esdsInfo.audioSpecificConfig);
          if (asc.sampleRateHz) sampleRateHz = asc.sampleRateHz;
          if (asc.channels) channels = asc.channels;
          const declaredBitrate = esdsInfo.avgBitrate > 0 ? esdsInfo.avgBitrate : esdsInfo.maxBitrate;
          if (declaredBitrate > 0) bitrateKbps = boundedPositive(declaredBitrate / 1000, MAX_BITRATE_KBPS);
        }
      }
      break;
    }
  }
  return {
    mime: "audio/mp4",
    codec,
    bitrateKbps,
    sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
    bitDepth: boundedPositive(bitDepth, MAX_BIT_DEPTH),
    channels: boundedPositive(channels, MAX_CHANNELS),
    durationMs,
    probeSource,
  };
}

export function parseProgressiveAudio({
  bytes,
  contentType = "",
  fileSizeBytes = null,
  durationFallbackMs = null,
} = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const normalizedMime = normalizeAudioMime(contentType);
  let parsed = null;
  if (startsWithAscii(data, 0, "OggS")) parsed = parseOgg(data);
  else if (startsWithAscii(data, 0, "fLaC")) parsed = parseFlac(data);
  else if (data.length >= 12 && startsWithAscii(data, 0, "RIFF") && startsWithAscii(data, 8, "WAVE")) parsed = parseWav(data);
  else if (data.length >= 8 && startsWithAscii(data, 4, "ftyp")) parsed = parseMp4(data);
  else if (data.length >= 10 && startsWithAscii(data, 0, "ID3")) parsed = parseMp3(data) || parseAdts(data);
  else if (data.length >= 4 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0) parsed = parseAdts(data);
  else if (data.length >= 4 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0) parsed = parseMp3(data) || parseAdts(data);
  if (!parsed && normalizedMime === "audio/mp4") parsed = parseMp4(data);

  const size = boundedNonNegative(fileSizeBytes, MAX_FILE_SIZE_BYTES);
  const fallbackDuration = boundedPositive(durationFallbackMs, MAX_DURATION_MS);
  let mime = parsed?.mime || normalizedMime;
  let codec = parsed?.codec || codecFromContentType(contentType) || fallbackCodecForMime(mime);
  let bitrateKbps = parsed?.bitrateKbps ?? null;
  let sampleRateHz = parsed?.sampleRateHz ?? null;
  let bitDepth = parsed?.bitDepth ?? null;
  let channels = parsed?.channels ?? null;
  let durationMs = parsed?.durationMs ?? fallbackDuration;
  let probeSource = parsed?.probeSource || "headers";

  if (bitrateKbps === null && size && size > 0 && durationMs && durationMs > 0) {
    const estimated = boundedPositive((size * 8) / durationMs, MAX_BITRATE_KBPS);
    if (estimated !== null) {
      bitrateKbps = estimated;
      probeSource = boundedText(`${probeSource}+estimated`, MAX_PROBE_SOURCE_CHARS);
    }
  }

  return {
    kind: "progressive",
    mime: boundedText(mime, 100) || "application/octet-stream",
    codec: boundedText(codec, MAX_CODEC_CHARS),
    bitrateKbps,
    sampleRateHz: boundedPositive(sampleRateHz, MAX_SAMPLE_RATE_HZ),
    bitDepth: boundedPositive(bitDepth, MAX_BIT_DEPTH),
    channels: boundedPositive(channels, MAX_CHANNELS),
    fileSizeBytes: size,
    durationMs: boundedPositive(durationMs, MAX_DURATION_MS),
    probeSource,
  };
}

export function isHlsText(text) {
  return String(text || "").replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

function parseHlsAttributes(raw) {
  const attrs = {};
  const text = String(raw || "");
  let pos = 0;
  while (pos < text.length) {
    while (pos < text.length && (text[pos] === "," || /\s/.test(text[pos]))) pos += 1;
    const keyStart = pos;
    while (pos < text.length && /[A-Za-z0-9-]/.test(text[pos])) pos += 1;
    const key = text.slice(keyStart, pos).toUpperCase();
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    if (!key || text[pos] !== "=") {
      const comma = text.indexOf(",", pos);
      if (comma === -1) break;
      pos = comma + 1;
      continue;
    }
    pos += 1;
    let value = "";
    if (text[pos] === '"') {
      pos += 1;
      while (pos < text.length && text[pos] !== '"') {
        if (text[pos] === "\\" && pos + 1 < text.length) pos += 1;
        value += text[pos++];
      }
      if (text[pos] === '"') pos += 1;
      while (pos < text.length && text[pos] !== ",") pos += 1;
    } else {
      const start = pos;
      while (pos < text.length && text[pos] !== ",") pos += 1;
      value = text.slice(start, pos).trim();
    }
    attrs[key] = value;
    while (pos < text.length && text[pos] !== ",") pos += 1;
    if (text[pos] === ",") pos += 1;
  }
  return attrs;
}

function unsignedAttribute(attrs, key) {
  const raw = attrs[key];
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseHlsMasterPlaylist(text, baseUrl = "") {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    let uri = "";
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (candidate.startsWith("#")) break;
      uri = candidate;
      break;
    }
    if (!uri) continue;
    let resolvedUri = "";
    try {
      resolvedUri = baseUrl ? new URL(uri, baseUrl).href : uri;
    } catch {
      continue;
    }
    const bandwidth = unsignedAttribute(attrs, "BANDWIDTH");
    const averageBandwidth = unsignedAttribute(attrs, "AVERAGE-BANDWIDTH");
    const rank = averageBandwidth && averageBandwidth > 0
      ? averageBandwidth
      : (bandwidth && bandwidth > 0 ? bandwidth : 0);
    const selectedBitrate = averageBandwidth && averageBandwidth > 0 ? averageBandwidth : bandwidth;
    const bitrateKbps = selectedBitrate && selectedBitrate > 0
      ? boundedPositive(selectedBitrate / 1000, MAX_BITRATE_KBPS)
      : null;
    variants.push({
      uri: resolvedUri,
      bandwidth,
      averageBandwidth,
      rank,
      peak: bandwidth || 0,
      bitrateKbps,
      codec: boundedText(attrs.CODECS, MAX_CODEC_CHARS),
    });
  }
  let best = null;
  for (const variant of variants) {
    if (!best || variant.rank > best.rank || (variant.rank === best.rank && variant.peak > best.peak)) {
      best = variant;
    }
  }
  return { isMaster: variants.length > 0, best };
}

export function parseHlsMediaPlaylist(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let ended = false;
  let sumSeconds = 0;
  let foundExtinf = false;
  let isMaster = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      ended = true;
      continue;
    }
    if (!line.startsWith("#EXTINF:")) continue;
    const valueText = line.slice("#EXTINF:".length).split(",")[0].trim();
    const seconds = Number(valueText);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_DURATION_MS / 1000) continue;
    sumSeconds += seconds;
    foundExtinf = true;
  }
  const durationMs = ended && foundExtinf
    ? boundedPositive(sumSeconds * 1000, MAX_DURATION_MS)
    : null;
  return { isMaster, ended, durationMs };
}
