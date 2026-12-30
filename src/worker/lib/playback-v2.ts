export type Id = string;
export type EpochMs = number;
export const PROVIDER_OPERATIONS = ["inspect", "browse", "search", "detail", "resolve"] as const;
export type ProviderOperation = (typeof PROVIDER_OPERATIONS)[number];
export const DELIVERY_KINDS = ["web-direct", "native-direct", "official-player"] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];
export interface ProviderDescriptor { providerId: Id; runtime: string; revision: Id; operations: readonly ProviderOperation[];
  delivery: readonly DeliveryKind[]; mediaPolicies: readonly ["strict-direct"] | readonly []; }
export interface MediaRef { providerId: Id; providerRevision: Id; itemId: Id; streamId?: Id; scope: "general" | "private" }
export interface DeviceCapabilitiesV1 { version: 1; platform: "web" | "native"; engine: "html-media" | "mse" | "native-player";
  formats: readonly ("hls" | "progressive")[]; codecs: readonly string[]; capabilities: readonly ("anonymous-cors" | "user-gesture-launch")[] }
export interface CreatePlanV2 { version: 2; mediaPolicy: "strict-direct"; requestId: Id; media: MediaRef; device: DeviceCapabilitiesV1;
  preferredKind?: DeliveryKind; replaces?: { id: Id; generation: number } }
export interface PlanBaseV2 { version: 2; mediaPolicy: "strict-direct"; planId: Id; requestId: Id; providerRevision: Id; issuedAt: EpochMs }
export interface LeaseV2 { id: Id; generation: number; expiresAt: EpochMs; renewAfter: EpochMs }
export interface MediaTargetV2 { url: string; format: "hls" | "progressive"; mime?: string; codecs?: readonly string[];
  mediaOrigins: readonly string[]; issuerExpiresAt?: EpochMs }
export type UnsupportedReason = "strict_direct_unavailable" | "format_unsupported" | "codec_unsupported" | "cors_unavailable"
  | "https_required" | "origin_not_allowed" | "provider_credentials_required" | "transform_required"
  | "official_player_required" | "native_client_required" | "private_revocation_unavailable";
export type UnsupportedAction = "choose_another_stream" | "request_official_player" | "use_native_client" | "refresh_catalog";
export type PlaybackPlanV2 = PlanBaseV2 & (
  | { kind: "web-direct"; startBefore: EpochMs; lease: LeaseV2; target: MediaTargetV2 & { engine: "html-media" | "mse" } }
  | { kind: "native-direct"; startBefore: EpochMs; lease: LeaseV2; target: MediaTargetV2 & { engine: "native-player" } }
  | { kind: "official-player"; startBefore: EpochMs; launch: { url: string; requiresUserGesture: true } }
  | { kind: "unsupported"; reason: UnsupportedReason; actions: readonly UnsupportedAction[] });
/** Internal resolver output; never serialize directly to a client. */
export interface ResolvedDirectCandidate { kind: "web-direct" | "native-direct"; engine: "html-media" | "mse" | "native-player";
  url: string; format: "hls" | "progressive"; mime?: string; codecs?: readonly string[]; mediaOrigins: readonly string[];
  issuerExpiresAt?: EpochMs; cors?: "anonymous" | "unavailable"; resourceControl: "allowlist" | "verified-policy";
  privateRevocation?: "supported" | "unavailable"; requiresCredentials?: boolean; requiresTransform?: boolean }
export interface ResolvedOfficialCandidate { kind: "official-player"; url: string; mediaOrigins: readonly string[];
  issuerExpiresAt?: EpochMs; privateRevocation?: "supported" | "unavailable"; requiresCredentials?: boolean }
export type ResolvedPlaybackCandidate = ResolvedDirectCandidate | ResolvedOfficialCandidate;
export interface PlaybackDecisionContext { now: EpochMs; issuedAt: EpochMs; planId: Id; startBefore?: EpochMs;
  provider: ProviderDescriptor; candidates: readonly ResolvedPlaybackCandidate[]; lease?: LeaseV2 }
export type PlaybackV2ErrorCode = "invalid_request" | "unsupported_version" | "invalid_media" | "invalid_device"
  | "invalid_choice" | "invalid_lease" | "invalid_context" | "provider_mismatch" | "invalid_plan" | "invalid_kind"
  | "plan_expired" | "late_lease" | "https_required" | "origin_not_allowed" | "provider_credentials_required";
export class PlaybackV2Error extends Error {
  constructor(readonly code: PlaybackV2ErrorCode, message: string) { super(message); this.name = "PlaybackV2Error"; } }
const REASONS = ["strict_direct_unavailable", "format_unsupported", "codec_unsupported", "cors_unavailable",
  "https_required", "origin_not_allowed", "provider_credentials_required", "transform_required",
  "official_player_required", "native_client_required", "private_revocation_unavailable"] as const satisfies readonly UnsupportedReason[];
const ACTIONS = ["choose_another_stream", "request_official_player", "use_native_client", "refresh_catalog"] as const satisfies readonly UnsupportedAction[];
const FORMATS = ["hls", "progressive"] as const;
const ENGINES = ["html-media", "mse", "native-player"] as const;
const PLATFORMS = ["web", "native"] as const;
const CAPABILITIES = ["anonymous-cors", "user-gesture-launch"] as const;
const SCOPES = ["general", "private"] as const;
const CREDENTIAL_FIELDS = new Set(["headers", "header", "customHeaders", "cookies", "cookie", "authorization",
  "proxyAuthorization", "referer", "referrer", "credentials", "credential", "auth"]);
const OFFICIAL_SECRET_PARAM = /(token|session|ticket|sig|signature|auth|key|handle)/i;
function fail(code: PlaybackV2ErrorCode, message: string): never { throw new PlaybackV2Error(code, message); }
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function exact(v: Record<string, unknown>, keys: readonly string[], code: PlaybackV2ErrorCode, label: string) {
  for (const key of Object.keys(v)) if (!keys.includes(key)) fail(code, `${label} has forbidden field: ${key}`);
}
function id(v: unknown, c: PlaybackV2ErrorCode, l: string): Id { if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)) fail(c, `Invalid ${l}`); return v; }
function epoch(v: unknown, c: PlaybackV2ErrorCode, l: string): EpochMs { if (!Number.isSafeInteger(v) || (v as number) < 0) fail(c, `Invalid ${l}`); return v as EpochMs; }
function one<T extends string>(v: unknown, allowed: readonly T[], c: PlaybackV2ErrorCode, l: string): T { if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) fail(c, `Invalid ${l}`); return v as T; }
function many<T extends string>(v: unknown, allowed: readonly T[], code: PlaybackV2ErrorCode, label: string): T[] {
  if (!Array.isArray(v)) fail(code, `${label} must be an array`);
  const out: T[] = [];
  for (const item of v) { const entry = one(item, allowed, code, label); if (out.includes(entry)) fail(code, `Duplicate ${label}`); out.push(entry); }
  return out;
}
function strings(v: unknown, code: PlaybackV2ErrorCode, label: string): string[] {
  if (!Array.isArray(v)) fail(code, `${label} must be an array`);
  const out: string[] = [];
  for (const item of v) { if (typeof item !== "string" || !item || item.length > 128 || out.includes(item)) fail(code, `Invalid ${label}`); out.push(item); }
  return out;
}
function mediaRef(v: unknown): MediaRef {
  if (!isRecord(v)) fail("invalid_media", "media must be an object");
  exact(v, ["providerId", "providerRevision", "itemId", "streamId", "scope"], "invalid_media", "media");
  const media: MediaRef = { providerId: id(v.providerId, "invalid_media", "media.providerId"), providerRevision: id(v.providerRevision, "invalid_media", "media.providerRevision"),
    itemId: id(v.itemId, "invalid_media", "media.itemId"), scope: one(v.scope, SCOPES, "invalid_media", "media.scope") };
  if (v.streamId !== undefined) media.streamId = id(v.streamId, "invalid_media", "media.streamId"); return media;
}
function deviceCapabilities(v: unknown): DeviceCapabilitiesV1 {
  if (!isRecord(v)) fail("invalid_device", "device must be an object");
  exact(v, ["version", "platform", "engine", "formats", "codecs", "capabilities"], "invalid_device", "device");
  if (v.version !== 1) fail("unsupported_version", "Only device version 1 is supported");
  const platform = one(v.platform, PLATFORMS, "invalid_device", "device.platform");
  const engine = one(v.engine, ENGINES, "invalid_device", "device.engine");
  if ((platform === "web" && engine === "native-player") || (platform === "native" && engine !== "native-player")) fail("invalid_device", "Inconsistent device platform and engine");
  return { version: 1, platform, engine, formats: many(v.formats, FORMATS, "invalid_device", "device.formats"),
    codecs: strings(v.codecs, "invalid_device", "device.codecs"), capabilities: many(v.capabilities, CAPABILITIES, "invalid_device", "device.capabilities") };
}
function providerDescriptor(v: unknown): ProviderDescriptor {
  if (!isRecord(v)) fail("invalid_context", "provider must be an object");
  exact(v, ["providerId", "runtime", "revision", "operations", "delivery", "mediaPolicies"], "invalid_context", "provider");
  if (typeof v.runtime !== "string" || !v.runtime || v.runtime.length > 128) fail("invalid_context", "Invalid provider.runtime");
  const policies = many(v.mediaPolicies, ["strict-direct"] as const, "invalid_context", "provider.mediaPolicies");
  return { providerId: id(v.providerId, "invalid_context", "provider.providerId"), runtime: v.runtime, revision: id(v.revision, "invalid_context", "provider.revision"),
    operations: many(v.operations, PROVIDER_OPERATIONS, "invalid_context", "provider.operations"), delivery: many(v.delivery, DELIVERY_KINDS, "invalid_context", "provider.delivery"),
    mediaPolicies: policies.length ? (["strict-direct"] as const) : ([] as const) };
}
export function validateCreatePlanV2(v: unknown): CreatePlanV2 {
  if (!isRecord(v)) fail("invalid_request", "request must be an object");
  if (v.version !== 2) fail("unsupported_version", "Only CreatePlanV2 version 2 is supported");
  exact(v, ["version", "mediaPolicy", "requestId", "media", "device", "preferredKind", "replaces"], "invalid_request", "request");
  if (v.mediaPolicy !== "strict-direct") fail("invalid_request", "v2 only accepts strict-direct");
  const request: CreatePlanV2 = { version: 2, mediaPolicy: "strict-direct", requestId: id(v.requestId, "invalid_request", "requestId"),
    media: mediaRef(v.media), device: deviceCapabilities(v.device) };
  if (v.preferredKind !== undefined) request.preferredKind = one(v.preferredKind, DELIVERY_KINDS, "invalid_choice", "preferredKind");
  if (v.replaces !== undefined) {
    if (!isRecord(v.replaces)) fail("invalid_choice", "replaces must be an object");
    exact(v.replaces, ["id", "generation"], "invalid_choice", "replaces");
    if (!Number.isSafeInteger(v.replaces.generation) || (v.replaces.generation as number) < 1) fail("invalid_choice", "replaces.generation must be >= 1");
    request.replaces = { id: id(v.replaces.id, "invalid_choice", "replaces.id"), generation: v.replaces.generation as number };
  }
  return request;
}
export function validateLeaseV2(v: unknown): LeaseV2 {
  if (!isRecord(v)) fail("invalid_lease", "lease must be an object");
  exact(v, ["id", "generation", "expiresAt", "renewAfter"], "invalid_lease", "lease");
  if (!Number.isSafeInteger(v.generation) || (v.generation as number) < 1) fail("invalid_lease", "lease.generation must be >= 1");
  const lease: LeaseV2 = { id: id(v.id, "invalid_lease", "lease.id"), generation: v.generation as number,
    expiresAt: epoch(v.expiresAt, "invalid_lease", "lease.expiresAt"), renewAfter: epoch(v.renewAfter, "invalid_lease", "lease.renewAfter") };
  if (lease.renewAfter >= lease.expiresAt) fail("invalid_lease", "renewAfter must precede expiresAt");
  return lease;
}
type TargetFailure = "https_required" | "origin_not_allowed" | "provider_credentials_required";
type TargetResult = { ok: true; url: string; origins: string[] } | { ok: false; reason: TargetFailure };
function urlOf(v: unknown): URL | null { if (typeof v !== "string" || !v) return null; try { return new URL(v); } catch { return null; } }
function assessTarget(urlValue: unknown, originsValue: unknown): TargetResult {
  const target = urlOf(urlValue);
  if (!target) return { ok: false, reason: "origin_not_allowed" };
  if (target.username || target.password) return { ok: false, reason: "provider_credentials_required" };
  if (target.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (!Array.isArray(originsValue) || !originsValue.length) return { ok: false, reason: "origin_not_allowed" };
  const origins: string[] = [];
  for (const raw of originsValue) {
    const origin = urlOf(raw);
    if (!origin) return { ok: false, reason: "origin_not_allowed" };
    if (origin.protocol !== "https:") return { ok: false, reason: "https_required" };
    if (origin.username || origin.password || origin.origin !== raw) return { ok: false, reason: "origin_not_allowed" };
    if (!origins.includes(origin.origin)) origins.push(origin.origin);
  }
  return origins.includes(target.origin) ? { ok: true, url: urlValue as string, origins } : { ok: false, reason: "origin_not_allowed" };
}
function containsNestedAddress(value: string): boolean {
  let candidate = value.trim();
  for (let depth = 0; depth < 3; depth += 1) {
    if (!candidate) return false;
    const normalized = candidate.replace(/\\/g, "/");
    if (normalized.includes("//") || /^[a-z][a-z0-9+.-]*:/i.test(normalized)) return true;
    let decoded: string;
    try { decoded = decodeURIComponent(candidate); } catch { return false; }
    if (decoded === candidate) return false;
    candidate = decoded.trim();
  }
  const normalized = candidate.replace(/\\/g, "/");
  return normalized.includes("//") || /^[a-z][a-z0-9+.-]*:/i.test(normalized);
}
function officialUrlIsSafe(value: string): boolean {
  if (value.includes("#")) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (containsNestedAddress(url.pathname)) return false;
  for (const [key, param] of url.searchParams) {
    if (OFFICIAL_SECRET_PARAM.test(key) || containsNestedAddress(param)) return false;
  }
  return true;
}
function hasCredentials(raw: Record<string, unknown>): boolean {
  return raw.requiresCredentials === true || Object.entries(raw).some(([key, value]) => value !== undefined && CREDENTIAL_FIELDS.has(key));
}
function candidateIssue(raw: Record<string, unknown>, request: CreatePlanV2, now: EpochMs): UnsupportedReason | null {
  if (hasCredentials(raw)) return "provider_credentials_required";
  if (raw.requiresTransform === true) return "transform_required";
  if (request.media.scope === "private" && raw.privateRevocation !== "supported") return "private_revocation_unavailable";
  if (raw.issuerExpiresAt !== undefined && (!Number.isSafeInteger(raw.issuerExpiresAt) || (raw.issuerExpiresAt as number) < 0)) return "strict_direct_unavailable";
  if (raw.mime !== undefined && (typeof raw.mime !== "string" || !raw.mime)) return "strict_direct_unavailable";
  if (raw.kind === "official-player") {
    if (!request.device.capabilities.includes("user-gesture-launch")) return "official_player_required";
    const assessed = assessTarget(raw.url, raw.mediaOrigins);
    return assessed.ok ? (officialUrlIsSafe(assessed.url) ? null : "origin_not_allowed") : assessed.reason;
  }
  if (raw.kind !== "web-direct" && raw.kind !== "native-direct") return "strict_direct_unavailable";
  if (raw.resourceControl !== "allowlist" && raw.resourceControl !== "verified-policy") return "strict_direct_unavailable";
  if (raw.format !== "hls" && raw.format !== "progressive") return "format_unsupported";
  if (!request.device.formats.includes(raw.format)) return "format_unsupported";
  if (raw.codecs !== undefined && (!Array.isArray(raw.codecs) || raw.codecs.some(code => typeof code !== "string" || !code || !request.device.codecs.includes(code)))) return "codec_unsupported";
  if (raw.kind === "web-direct") {
    if (raw.engine !== "html-media" && raw.engine !== "mse") return "strict_direct_unavailable";
    if (request.device.platform !== "web" || raw.engine !== request.device.engine) return "strict_direct_unavailable";
    if (raw.cors !== "anonymous" || !request.device.capabilities.includes("anonymous-cors")) return "cors_unavailable";
  } else if (request.device.platform !== "native" || request.device.engine !== "native-player" || raw.engine !== "native-player") {
    return request.device.platform === "web" ? "native_client_required" : "strict_direct_unavailable";
  }
  const assessed = assessTarget(raw.url, raw.mediaOrigins);
  if (!assessed.ok) return assessed.reason;
  return raw.issuerExpiresAt !== undefined && now >= (raw.issuerExpiresAt as number) ? "strict_direct_unavailable" : null;
}
function parseTarget(rawValue: unknown, kind: "web-direct" | "native-direct", now: EpochMs, code: PlaybackV2ErrorCode) {
  if (!isRecord(rawValue)) fail(code, "target must be an object");
  exact(rawValue, ["engine", "url", "format", "mime", "codecs", "mediaOrigins", "issuerExpiresAt"], code, "target");
  const format = one(rawValue.format, FORMATS, code, "target.format");
  const assessed = assessTarget(rawValue.url, rawValue.mediaOrigins);
  if (!assessed.ok) fail(assessed.reason, `Target rejected: ${assessed.reason}`);
  const engine = kind === "web-direct" ? one(rawValue.engine, ["html-media", "mse"] as const, code, "target.engine") : one(rawValue.engine, ["native-player"] as const, code, "target.engine");
  const target: MediaTargetV2 = { url: assessed.url, format, mediaOrigins: assessed.origins };
  if (rawValue.mime !== undefined) { if (typeof rawValue.mime !== "string" || !rawValue.mime) fail(code, "Invalid target.mime"); target.mime = rawValue.mime; }
  if (rawValue.codecs !== undefined) target.codecs = strings(rawValue.codecs, code, "target.codecs");
  if (rawValue.issuerExpiresAt !== undefined) {
    const issuerExpiresAt = epoch(rawValue.issuerExpiresAt, code, "target.issuerExpiresAt");
    if (now >= issuerExpiresAt) fail("plan_expired", "Issuer credential has expired");
    target.issuerExpiresAt = issuerExpiresAt;
  }
  return { ...target, engine } as MediaTargetV2 & { engine: "html-media" | "mse" | "native-player" };
}
function actionsFor(reason: UnsupportedReason, platform: DeviceCapabilitiesV1["platform"]): UnsupportedAction[] {
  if (reason === "official_player_required") return ["request_official_player"];
  if (reason === "native_client_required") return ["use_native_client"];
  if (reason === "codec_unsupported" && platform === "web") return ["choose_another_stream", "use_native_client"];
  if (reason === "provider_credentials_required" || reason === "transform_required") return ["choose_another_stream", "request_official_player"];
  return ["choose_another_stream"];
}
function unsupported(base: PlanBaseV2, reason: UnsupportedReason, platform: DeviceCapabilitiesV1["platform"]): PlaybackPlanV2 {
  return { ...base, kind: "unsupported", reason, actions: actionsFor(reason, platform) };
}
function startBeforeOf(context: PlaybackDecisionContext, issuedAt: EpochMs): EpochMs {
  if (context.startBefore === undefined) fail("invalid_context", "startBefore is required");
  const startBefore = epoch(context.startBefore, "invalid_context", "startBefore");
  if (issuedAt >= startBefore) fail("invalid_context", "issuedAt must precede startBefore");
  return startBefore;
}
function directPlan(request: CreatePlanV2, context: PlaybackDecisionContext, base: PlanBaseV2, candidate: ResolvedDirectCandidate): PlaybackPlanV2 {
  const startBefore = startBeforeOf(context, base.issuedAt);
  if (context.now >= startBefore) fail("plan_expired", "start window has elapsed");
  if (context.lease === undefined) fail("invalid_context", "direct playback requires a lease");
  const lease = validateLeaseV2(context.lease);
  if (lease.renewAfter < base.issuedAt) fail("invalid_lease", "lease.renewAfter precedes issuedAt");
  if (request.replaces) {
    if (lease.id !== request.replaces.id) fail("invalid_lease", "replacement must keep the same lease id");
    if (lease.generation !== request.replaces.generation + 1) fail("late_lease", "replacement generation must be previous + 1");
  }
  const state = evaluateLeaseV2(lease, { now: context.now, generation: request.replaces?.generation ?? 0 });
  if (state === "late") fail("late_lease", "lease generation is stale");
  if (state === "expired") fail("plan_expired", "lease has expired");
  if (startBefore > lease.expiresAt) fail("invalid_context", "startBefore exceeds lease expiry");
  const raw = candidate as unknown as Record<string, unknown>;
  const picked = Object.fromEntries(["engine", "url", "format", "mime", "codecs", "mediaOrigins", "issuerExpiresAt"].filter(key => raw[key] !== undefined).map(key => [key, raw[key]]));
  const target = parseTarget(picked, candidate.kind, context.now, "invalid_context");
  if (target.issuerExpiresAt !== undefined && startBefore > target.issuerExpiresAt) fail("invalid_context", "startBefore exceeds issuer expiry");
  return candidate.kind === "web-direct"
    ? { ...base, kind: "web-direct", startBefore, lease, target: { ...target, engine: target.engine as "html-media" | "mse" } }
    : { ...base, kind: "native-direct", startBefore, lease, target: { ...target, engine: "native-player" } };
}
function officialPlan(context: PlaybackDecisionContext, base: PlanBaseV2, raw: Record<string, unknown>): PlaybackPlanV2 {
  const startBefore = startBeforeOf(context, base.issuedAt);
  if (context.now >= startBefore) fail("plan_expired", "start window has elapsed");
  const assessed = assessTarget(raw.url, raw.mediaOrigins);
  if (!assessed.ok) fail(assessed.reason, "Official target rejected");
  if (!officialUrlIsSafe(assessed.url)) fail("origin_not_allowed", "Unapproved official launch URL");
  if (raw.issuerExpiresAt !== undefined) {
    const expiresAt = epoch(raw.issuerExpiresAt, "invalid_context", "issuerExpiresAt");
    if (startBefore > expiresAt) fail("invalid_context", "startBefore exceeds issuer expiry");
    if (context.now >= expiresAt) fail("plan_expired", "official link has expired");
  }
  return { ...base, kind: "official-player", startBefore, launch: { url: assessed.url, requiresUserGesture: true } };
}
function missingReason(request: CreatePlanV2, delivered: readonly ResolvedPlaybackCandidate[]): UnsupportedReason {
  if (request.preferredKind === "official-player") return "official_player_required";
  if (request.preferredKind === "native-direct" && request.device.platform === "web") return "native_client_required";
  if (!request.preferredKind && request.device.platform === "web" && delivered.some(c => c.kind === "native-direct")) return "native_client_required";
  return !request.preferredKind && delivered.some(c => c.kind === "official-player") ? "official_player_required" : "strict_direct_unavailable";
}
export function decidePlaybackV2(value: unknown, context: PlaybackDecisionContext): PlaybackPlanV2 {
  const request = validateCreatePlanV2(value);
  if (!isRecord(context)) fail("invalid_context", "decision context must be an object");
  const now = epoch(context.now, "invalid_context", "now"); const issuedAt = epoch(context.issuedAt, "invalid_context", "issuedAt");
  const planId = id(context.planId, "invalid_context", "planId");
  if (now < issuedAt) fail("invalid_context", "now precedes issuedAt");
  const provider = providerDescriptor(context.provider);
  if (provider.providerId !== request.media.providerId || provider.revision !== request.media.providerRevision) fail("provider_mismatch", "Provider descriptor does not match media handle");
  if (!Array.isArray(context.candidates)) fail("invalid_context", "candidates must be an array");
  const base: PlanBaseV2 = { version: 2, mediaPolicy: "strict-direct", planId, requestId: request.requestId, providerRevision: request.media.providerRevision, issuedAt };
  if (!provider.operations.includes("resolve") || provider.mediaPolicies.length === 0) return unsupported(base, "strict_direct_unavailable", request.device.platform);
  const delivered: ResolvedPlaybackCandidate[] = [];
  for (const item of context.candidates) if (isRecord(item) && typeof item.kind === "string" && (DELIVERY_KINDS as readonly string[]).includes(item.kind) && provider.delivery.includes(item.kind as DeliveryKind)) delivered.push(item as unknown as ResolvedPlaybackCandidate);
  const wanted: DeliveryKind = request.preferredKind ?? (request.device.platform === "web" ? "web-direct" : "native-direct");
  const pool = delivered.filter(candidate => candidate.kind === wanted);
  if (pool.length === 0) return unsupported(base, missingReason(request, delivered), request.device.platform);
  let firstIssue: UnsupportedReason | null = null;
  for (const candidate of pool) {
    const raw = candidate as unknown as Record<string, unknown>; const issue = candidateIssue(raw, request, now);
    if (issue) { firstIssue ??= issue; continue; }
    return candidate.kind === "official-player" ? officialPlan(context, base, raw) : directPlan(request, context, base, candidate as ResolvedDirectCandidate);
  }
  return unsupported(base, firstIssue ?? missingReason(request, delivered), request.device.platform);
}
export type LeaseStatus = "current" | "renew" | "expired" | "late";
export function evaluateLeaseV2(value: unknown, state: { now: EpochMs; generation: number }): LeaseStatus {
  const lease = validateLeaseV2(value); const now = epoch(state.now, "invalid_lease", "now");
  if (!Number.isSafeInteger(state.generation) || state.generation < 0) fail("invalid_lease", "Invalid generation");
  if (lease.generation < state.generation) return "late";
  if (now >= lease.expiresAt) return "expired";
  return now >= lease.renewAfter ? "renew" : "current";
}
export function validatePlaybackPlanV2(value: unknown, options: { now: EpochMs }): PlaybackPlanV2 {
  if (!isRecord(value)) fail("invalid_plan", "plan must be an object");
  if (value.version !== 2) fail("unsupported_version", "Only PlaybackPlanV2 version 2 is supported");
  if (!isRecord(options)) fail("invalid_plan", "validation options are required");
  const now = epoch(options.now, "invalid_plan", "now"); const kind = value.kind;
  if (kind !== "unsupported" && !(DELIVERY_KINDS as readonly string[]).includes(kind as string)) fail("invalid_kind", "Unknown PlaybackPlanV2 branch");
  if (value.mediaPolicy !== "strict-direct") fail("invalid_plan", "v2 only accepts strict-direct");
  const base: PlanBaseV2 = { version: 2, mediaPolicy: "strict-direct", planId: id(value.planId, "invalid_plan", "planId"),
    requestId: id(value.requestId, "invalid_plan", "requestId"), providerRevision: id(value.providerRevision, "invalid_plan", "providerRevision"),
    issuedAt: epoch(value.issuedAt, "invalid_plan", "issuedAt") };
  const baseKeys = ["version", "mediaPolicy", "planId", "requestId", "providerRevision", "issuedAt", "kind"];
  if (kind === "unsupported") {
    exact(value, [...baseKeys, "reason", "actions"], "invalid_plan", "plan");
    const reason = one(value.reason, REASONS, "invalid_plan", "reason"); const actions = many(value.actions, ACTIONS, "invalid_plan", "actions");
    if (!actions.length) fail("invalid_plan", "Unsupported actions must not be empty");
    return { ...base, kind: "unsupported", reason, actions };
  }
  if (kind === "official-player") {
    exact(value, [...baseKeys, "startBefore", "launch"], "invalid_plan", "plan");
    const startBefore = epoch(value.startBefore, "invalid_plan", "startBefore");
    if (base.issuedAt >= startBefore) fail("invalid_plan", "issuedAt must precede startBefore");
    if (now >= startBefore) fail("plan_expired", "start window has elapsed");
    if (!isRecord(value.launch)) fail("invalid_plan", "launch must be an object");
    exact(value.launch, ["url", "requiresUserGesture"], "invalid_plan", "launch");
    if (value.launch.requiresUserGesture !== true) fail("invalid_plan", "Official launch requires a user gesture");
    const launch = urlOf(value.launch.url); if (!launch) fail("invalid_plan", "launch.url is invalid");
    if (launch.username || launch.password) fail("provider_credentials_required", "launch.url embeds credentials");
    if (launch.protocol !== "https:") fail("https_required", "launch.url must use HTTPS");
    const rawUrl = value.launch.url as string; if (!officialUrlIsSafe(rawUrl)) fail("origin_not_allowed", "Unapproved official launch URL");
    return { ...base, kind: "official-player", startBefore, launch: { url: rawUrl, requiresUserGesture: true } };
  }
  exact(value, [...baseKeys, "startBefore", "lease", "target"], "invalid_plan", "plan");
  const startBefore = epoch(value.startBefore, "invalid_plan", "startBefore");
  if (base.issuedAt >= startBefore) fail("invalid_plan", "issuedAt must precede startBefore");
  if (now >= startBefore) fail("plan_expired", "start window has elapsed");
  const lease = validateLeaseV2(value.lease);
  if (lease.renewAfter < base.issuedAt) fail("invalid_lease", "lease.renewAfter precedes issuedAt");
  if (startBefore > lease.expiresAt) fail("invalid_plan", "startBefore exceeds lease expiry");
  if (now >= lease.expiresAt) fail("plan_expired", "lease has expired");
  const directKind = kind as "web-direct" | "native-direct"; const target = parseTarget(value.target, directKind, now, "invalid_plan");
  if (target.issuerExpiresAt !== undefined && startBefore > target.issuerExpiresAt) fail("invalid_plan", "startBefore exceeds issuer expiry");
  return directKind === "web-direct"
    ? { ...base, kind: "web-direct", startBefore, lease, target: { ...target, engine: target.engine as "html-media" | "mse" } }
    : { ...base, kind: "native-direct", startBefore, lease, target: { ...target, engine: "native-player" } };
}
