// MyTV 0.18.1 J3 local Open Films adapter: fixed built-in sources only, no network, storage, paths or credentials.
import { createHash } from "node:crypto";
import { runHpp } from "../../src/hpp/runtime-core";
import { readHppRuntimeMeta } from "../../src/worker/lib/hpp-meta";
import {
  createProviderSearchDescriptor,
  runProviderSearch,
  type ProviderSearchContract,
  type ProviderSearchInput,
} from "../../src/worker/lib/provider-search";

const VERSIONS = ["1.0.0", "1.0.1"] as const;
type OpenFilmsVersion = (typeof VERSIONS)[number];

const LIMITS = Object.freeze({
  pageSize: 2,
  minPage: 1,
  maxPage: 50,
  maxKeywordChars: 64,
  maxKeywordBytes: 256,
});
const COMMON_META = Object.freeze({
  id: "open-films",
  name: "Blender 开放电影",
  protocol: 1,
  mature: false,
});
const SOURCE_HASHES: Record<OpenFilmsVersion, string> = Object.freeze({
  "1.0.0": "f80dce5d4acf30129abed9600899761d8fcddbd12779000bee87e829505fd053",
  "1.0.1": "8432a3de5109f87cb90e5aefc2a6354a3bab78546849804e71ceb79b0754d377",
});
const SOURCE_FIELDS_MESSAGE = "sources must contain exactly the 1.0.0 and 1.0.1 source strings";
const INPUT_MESSAGE = "search input must be exactly {keyword,page}";
const TEXT_ENCODER = new TextEncoder();

type OpenFilmsSearchItem = { id: string; title: string };
type OpenFilmsSearchResult = { items: OpenFilmsSearchItem[]; more: boolean };
type CodedError = Error & { code: string };

function fail(code: string, message: string): CodedError {
  return Object.assign(new Error(message), { name: "OpenFilmsSearchError", code });
}

function isVersion(value: unknown): value is OpenFilmsVersion {
  return value === "1.0.0" || value === "1.0.1";
}

function readExactFields(
  input: unknown,
  fields: readonly string[],
  code: string,
  message: string,
): Record<string, unknown> {
  const invalid = () => fail(code, message);
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid();
  let prototype: object | null;
  let keys: PropertyKey[];
  try {
    prototype = Object.getPrototypeOf(input);
    keys = Reflect.ownKeys(input);
  } catch {
    throw invalid();
  }
  if (
    (prototype !== Object.prototype && prototype !== null)
    || keys.length !== fields.length
    || fields.some(field => !keys.includes(field))
  ) {
    throw invalid();
  }
  const values = Object.create(null) as Record<string, unknown>;
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) throw invalid();
    values[field] = descriptor.value;
  }
  return values;
}

function snapshotSources(sources: Record<OpenFilmsVersion, string>): Readonly<Record<OpenFilmsVersion, string>> {
  const fields = readExactFields(sources, VERSIONS, "invalid_sources", SOURCE_FIELDS_MESSAGE);
  const snapshot = Object.create(null) as Record<OpenFilmsVersion, string>;
  for (const version of VERSIONS) {
    const value = fields[version];
    if (typeof value !== "string") throw fail("invalid_sources", SOURCE_FIELDS_MESSAGE);
    snapshot[version] = value;
  }
  return Object.freeze(snapshot);
}

function verifySource(version: OpenFilmsVersion, source: string): void {
  const digest = createHash("sha256").update(source, "utf8").digest("hex");
  if (digest !== SOURCE_HASHES[version]) {
    throw fail("source_hash_mismatch", `source SHA256 does not match the fixed ${version} whitelist entry`);
  }
  let meta;
  try {
    meta = readHppRuntimeMeta(source);
  } catch (error) {
    throw fail("source_metadata_mismatch", error instanceof Error ? error.message : "plugin metadata is invalid");
  }
  if (
    meta.id !== COMMON_META.id
    || meta.name !== COMMON_META.name
    || meta.version !== version
    || meta.protocol !== COMMON_META.protocol
    || meta.mature !== COMMON_META.mature
  ) {
    throw fail("source_metadata_mismatch", `plugin metadata does not match the fixed ${version} whitelist entry`);
  }
}

function validateInput(input: unknown): ProviderSearchInput {
  const fields = readExactFields(input, ["keyword", "page"], "invalid_input", INPUT_MESSAGE);
  const rawKeyword = fields.keyword;
  const page = fields.page;
  if (
    typeof rawKeyword !== "string"
    || rawKeyword.length > LIMITS.maxKeywordChars
    || /[\u0000-\u001f\u007f]/.test(rawKeyword)
  ) {
    throw fail("invalid_input", INPUT_MESSAGE);
  }
  const keyword = rawKeyword.trim();
  if (keyword.length > LIMITS.maxKeywordChars || TEXT_ENCODER.encode(keyword).byteLength > LIMITS.maxKeywordBytes) {
    throw fail("invalid_input", INPUT_MESSAGE);
  }
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < LIMITS.minPage || page > LIMITS.maxPage) {
    throw fail("invalid_input", INPUT_MESSAGE);
  }
  return { keyword, page };
}

function normalizeResult(raw: unknown): OpenFilmsSearchResult {
  const invalid = () => fail("invalid_response", "plugin returned an invalid search page");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.items) || record.items.length > LIMITS.pageSize) throw invalid();
  const items = record.items.map(entry => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw invalid();
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || item.id.length === 0 || typeof item.title !== "string" || item.title.length === 0) {
      throw invalid();
    }
    return { id: item.id, title: item.title };
  });
  const more = typeof record.next === "string" && record.next.length > 0;
  return { items, more };
}

export function createOpenFilmsSearch(sources: Record<OpenFilmsVersion, string>) {
  const sourceSnapshot = snapshotSources(sources);
  let activeVersion: OpenFilmsVersion = "1.0.0";
  let previousVersion: OpenFilmsVersion | null = null;
  let versionEpoch = 0;

  async function runVerifiedSource(
    source: string,
    input: ProviderSearchInput,
  ): Promise<OpenFilmsSearchResult> {
    const offset = (input.page - LIMITS.minPage) * LIMITS.pageSize;
    const raw = await runHpp(source, "search.search", {
      query: input.keyword,
      cursor: String(offset),
      limit: LIMITS.pageSize,
    });
    return normalizeResult(raw);
  }

  async function execute(
    version: OpenFilmsVersion,
    input: ProviderSearchInput,
  ): Promise<OpenFilmsSearchResult> {
    const source = sourceSnapshot[version];
    verifySource(version, source);
    return runVerifiedSource(source, input);
  }

  const provider: ProviderSearchContract<OpenFilmsSearchResult> = {
    get descriptor() {
      return createProviderSearchDescriptor("open-films", "hpp-quickjs", activeVersion);
    },
    configuration: "configured",
    search: async input => execute(activeVersion, validateInput(input)),
  };

  async function search(input: unknown): Promise<OpenFilmsSearchResult> {
    return runProviderSearch(provider, input as ProviderSearchInput);
  }

  function version(): string {
    return activeVersion;
  }

  async function activate(versionToActivate: string): Promise<void> {
    if (!isVersion(versionToActivate)) {
      throw fail("unsupported_version", "only the fixed built-in versions 1.0.0 and 1.0.1 are supported");
    }
    const epoch = versionEpoch;
    const source = sourceSnapshot[versionToActivate];
    verifySource(versionToActivate, source);
    const probe = await runVerifiedSource(source, { keyword: "Bunny", page: 1 });
    if (epoch !== versionEpoch) {
      throw fail("activation_cancelled", "activation was cancelled by rollback");
    }
    if (
      probe.more
      || probe.items.length !== 1
      || probe.items[0].id !== "big-buck-bunny"
      || probe.items[0].title !== "大雄兔 / Big Buck Bunny"
    ) {
      throw fail("probe_failed", "Open Films Bunny probe did not return the expected catalog entry");
    }
    if (versionToActivate !== activeVersion) {
      previousVersion = activeVersion;
      activeVersion = versionToActivate;
    }
  }

  function rollback(): void {
    versionEpoch += 1;
    if (previousVersion === null) return;
    activeVersion = previousVersion;
    previousVersion = null;
  }

  return { search, version, activate, rollback };
}
