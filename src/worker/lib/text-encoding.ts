import { HttpError } from "./http";

/**
 * Decode upstream textual responses using an explicit, bounded encoding
 * contract. BOM / UTF-16 byte patterns are authoritative; otherwise an XML
 * declaration or Content-Type charset is used. Conflicting signals, unknown
 * encodings and invalid byte sequences are rejected instead of silently
 * substituting U+FFFD.
 */
export type RemoteTextEncoding =
  | "utf-8"
  | "utf-16le"
  | "utf-16be"
  | "gb18030"
  | "big5";

type NormalizedEncoding = RemoteTextEncoding | "utf-16";

export interface DecodedRemoteText {
  text: string;
  encoding: RemoteTextEncoding;
}

const ENCODING_ALIASES = new Map<string, NormalizedEncoding>([
  ["utf-8", "utf-8"],
  ["utf8", "utf-8"],
  ["utf-16", "utf-16"],
  ["utf16", "utf-16"],
  ["utf-16le", "utf-16le"],
  ["utf16le", "utf-16le"],
  ["utf-16be", "utf-16be"],
  ["utf16be", "utf-16be"],
  ["gb18030", "gb18030"],
  ["gbk", "gb18030"],
  ["x-gbk", "gb18030"],
  ["gb2312", "gb18030"],
  ["gb_2312-80", "gb18030"],
  ["big5", "big5"],
  ["big5-hkscs", "big5"],
  ["x-x-big5", "big5"],
]);

function normalizeEncoding(raw: string | null | undefined): NormalizedEncoding | null {
  if (typeof raw !== "string") return null;
  return ENCODING_ALIASES.get(raw.trim().replace(/^['"]|['"]$/g, "").toLowerCase()) ?? null;
}

/** True only for encoding labels this application can safely decode. */
export function isSupportedXmlEncodingLabel(raw: string | null | undefined): boolean {
  return normalizeEncoding(raw) !== null;
}

function encodingError(code: string, message: string): HttpError {
  return new HttpError(422, code, message);
}

function contentTypeCharset(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

function detectBom(bytes: Uint8Array): { encoding: RemoteTextEncoding; offset: number } | null {
  if (hasPrefix(bytes, [0x00, 0x00, 0xfe, 0xff]) || hasPrefix(bytes, [0xff, 0xfe, 0x00, 0x00])) {
    throw encodingError("unsupported_text_encoding", "不支持 UTF-32 文本编码");
  }
  if (hasPrefix(bytes, [0xef, 0xbb, 0xbf])) return { encoding: "utf-8", offset: 3 };
  if (hasPrefix(bytes, [0xff, 0xfe])) return { encoding: "utf-16le", offset: 2 };
  if (hasPrefix(bytes, [0xfe, 0xff])) return { encoding: "utf-16be", offset: 2 };
  return null;
}

function detectUtf16Signature(bytes: Uint8Array): RemoteTextEncoding | null {
  if (hasPrefix(bytes, [0x00, 0x3c, 0x00, 0x3f])) return "utf-16be";
  if (hasPrefix(bytes, [0x3c, 0x00, 0x3f, 0x00])) return "utf-16le";
  return null;
}

function xmlDeclarationEncoding(bytes: Uint8Array, probeEncoding: RemoteTextEncoding): string | null {
  const slice = bytes.subarray(0, Math.min(bytes.length, 2048));
  let prefix: string;
  try {
    prefix = new TextDecoder(probeEncoding, { fatal: false }).decode(slice);
  } catch {
    return null;
  }
  const normalized = prefix.replace(/^\uFEFF/, "");
  if (!/^\s*<\?xml(?:\s|\?>)/i.test(normalized)) return null;
  const end = normalized.indexOf("?>");
  if (end < 0) return null;
  const head = normalized.slice(0, end);
  const match = /\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(head);
  return match?.[1] ?? match?.[2] ?? null;
}

function isConcreteEncoding(value: NormalizedEncoding | null): value is RemoteTextEncoding {
  return value !== null && value !== "utf-16";
}

function familyCompatible(
  concrete: RemoteTextEncoding,
  other: NormalizedEncoding,
): boolean {
  if (other === "utf-16") return concrete === "utf-16le" || concrete === "utf-16be";
  return concrete === other;
}

/**
 * Decode an upstream text body. Contradictory or unsupported signals fail with
 * a typed 422; we never return mojibake containing replacement characters.
 */
export function decodeRemoteText(
  bytes: Uint8Array,
  contentType?: string,
): DecodedRemoteText {
  const bom = detectBom(bytes);
  const signature = bom ? null : detectUtf16Signature(bytes);
  const detected = bom?.encoding ?? signature;

  const charsetRaw = contentTypeCharset(contentType);
  const charset = charsetRaw === null ? null : normalizeEncoding(charsetRaw);
  if (charsetRaw !== null && charset === null) {
    throw encodingError("unsupported_text_encoding", "远程源响应声明了不支持的文本编码");
  }

  const declarationRaw = xmlDeclarationEncoding(bytes, detected ?? "utf-8");
  const declaration = declarationRaw === null ? null : normalizeEncoding(declarationRaw);
  if (declarationRaw !== null && declaration === null) {
    throw encodingError("unsupported_text_encoding", "XML 声明了不支持的文本编码");
  }

  if (detected && declaration) {
    if (!familyCompatible(detected, declaration)) {
      throw encodingError("text_encoding_conflict", "BOM 与 XML 声明的文本编码不一致");
    }
  }
  if (detected && charset) {
    if (!familyCompatible(detected, charset)) {
      throw encodingError("text_encoding_conflict", "响应头与 BOM 的文本编码不一致");
    }
  }
  if (!detected && declaration && charset) {
    const compatible = declaration === charset
      || (declaration === "utf-16" && (charset === "utf-16le" || charset === "utf-16be"))
      || (charset === "utf-16" && (declaration === "utf-16le" || declaration === "utf-16be"));
    if (!compatible) {
      throw encodingError("text_encoding_conflict", "响应头与 XML 声明的文本编码不一致");
    }
  }

  let encoding: RemoteTextEncoding;
  if (detected) {
    encoding = detected;
  } else if (isConcreteEncoding(declaration)) {
    encoding = declaration;
  } else if (declaration === "utf-16") {
    throw encodingError("unsupported_text_encoding", "缺少 UTF-16 字节序标记，无法安全解码");
  } else if (isConcreteEncoding(charset)) {
    encoding = charset;
  } else if (charset === "utf-16") {
    throw encodingError("unsupported_text_encoding", "缺少 UTF-16 字节序标记，无法安全解码");
  } else {
    encoding = "utf-8";
  }

  const body = bytes.subarray(bom?.offset ?? 0);
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(body);
    return { text, encoding };
  } catch {
    throw encodingError("text_decode_failed", "远程源文本编码无效或内容已损坏");
  }
}
