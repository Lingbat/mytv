import type { PlaybackResource, SignedPlaybackToken } from "./token";

export type ProviderOperation = "inspect" | "browse" | "search" | "detail" | "play";

// Host capabilities describe the available integration. They are independent
// of the verification level of a particular source, plugin, or media line.
export const PROVIDER_OPERATIONS = {
  live: ["inspect", "browse", "play"],
  maccms: ["inspect", "browse", "search", "detail", "play"],
  hpp: ["inspect", "browse", "search", "detail", "play"],
  subscription: ["inspect"],
  radio: ["browse", "play"],
  music: ["browse", "search", "play"],
} as const satisfies Record<string, readonly ProviderOperation[]>;

export type Provider = keyof typeof PROVIDER_OPERATIONS;
export type ProviderHost = "mytv" | "hpp-worker" | "external" | "none";

export interface ProviderCapability<Runtime extends string = Provider> {
  runtime: Runtime;
  label: string;
  supported: boolean;
  host: ProviderHost;
  operations: readonly ProviderOperation[];
  blocker?: string;
}

export function providerOperations(runtime: string): readonly ProviderOperation[] {
  return Object.hasOwn(PROVIDER_OPERATIONS, runtime) ? PROVIDER_OPERATIONS[runtime as Provider] : [];
}

interface SelectedLine {
  versionId: string;
  channelIndex: number;
  lineIndex: number;
  lineCount: number;
  resource: PlaybackResource;
}

/** Internal selection consumed by the Worker lease and token path. */
export type PlaybackPlan = SelectedLine & (
  | { provider: "live" }
  | { provider: "maccms"; grantId?: string }
  | { provider: "radio"; streamId: string }
  | { provider: "music"; streamId: string; mime?: string; codec?: string }
);

/** Keep the established /api/play response fields while projecting signed plans. */
export function projectPlaybackPlan(
  plan: PlaybackPlan,
  leaseId: string,
  signed: SignedPlaybackToken,
  leaseExpiresAt: number,
) {
  const playback = {
    leaseId,
    lineCount: plan.lineCount,
    kind: plan.resource.kind,
    url: `/p/${signed.token}`,
    expiresAt: signed.expiresAt,
    leaseExpiresAt,
  };
  if (plan.provider === "music") {
    return {
      ...playback,
      streamId: plan.streamId,
      ...(plan.mime ? { mime: plan.mime } : {}),
      ...(plan.codec ? { codec: plan.codec } : {}),
    };
  }
  return {
    ...playback,
    lineIndex: plan.lineIndex,
    ...(plan.provider === "radio" ? { streamId: plan.streamId } : {}),
  };
}
