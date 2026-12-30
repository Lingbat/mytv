import type { ProviderDescriptor } from "./playback-v2";

/** Unified internal search input. Credentials and caller identity stay in adapters. */
export interface ProviderSearchInput {
  readonly keyword: string;
  readonly page: number;
}

export type ProviderSearchConfiguration = "configured" | "unconfigured";

/** Reuses ProviderDescriptor while fixing search-only delivery capabilities. */
export type ProviderSearchDescriptor = Omit<
  ProviderDescriptor,
  "operations" | "delivery" | "mediaPolicies"
> & {
  readonly operations: readonly ["search"];
  readonly delivery: readonly [];
  readonly mediaPolicies: readonly [];
};

/** Each adapter keeps its own strong result type and stable item ids. */
export interface ProviderSearchContract<TResult> {
  readonly descriptor: ProviderSearchDescriptor;
  readonly configuration: ProviderSearchConfiguration;
  search(input: ProviderSearchInput): Promise<TResult>;
}

export class ProviderSearchUnavailableError extends Error {
  readonly code = "provider_search_unavailable";

  constructor(readonly providerId: string) {
    super("搜索引擎未配置");
    this.name = "ProviderSearchUnavailableError";
  }
}

/** `adapterVersion` is recorded as the descriptor's immutable revision. */
export function createProviderSearchDescriptor(
  providerId: string,
  runtime: string,
  adapterVersion: string,
): ProviderSearchDescriptor {
  return {
    providerId,
    runtime,
    revision: adapterVersion,
    operations: ["search"],
    delivery: [],
    mediaPolicies: [],
  };
}

/** Configuration is a local declaration, never an online health probe. */
export async function runProviderSearch<TResult>(
  provider: ProviderSearchContract<TResult>,
  input: ProviderSearchInput,
): Promise<TResult> {
  if (provider.configuration !== "configured") {
    throw new ProviderSearchUnavailableError(provider.descriptor.providerId);
  }
  return provider.search(input);
}
