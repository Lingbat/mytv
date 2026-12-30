import type { Env } from "../env";
import { json } from "./http";

export type DirectEgressOperation = "plan" | "renew" | "stop";

export const DIRECT_EGRESS_FAILURE_THRESHOLD = 5;
export const DIRECT_EGRESS_COOLDOWN_MS = 30_000;

const SCHEMA = "mytv.direct-egress.v1" as const;
const OPERATIONS: readonly DirectEgressOperation[] = ["plan", "renew", "stop"];

interface OperationCounters {
  requests: number;
  allowed: number;
  completed: number;
  failed: number;
  killBlocked: number;
  circuitBlocked: number;
}

interface GuardState {
  operations: Record<DirectEgressOperation, OperationCounters>;
  killBlocked: number;
  circuitBlocked: number;
  serverFailures: number;
  exceptions: number;
  circuitOpened: number;
  circuitProbes: number;
  consecutiveFailures: number;
  openedAt: number | null;
  probeInFlight: boolean;
}

export interface DirectEgressSnapshot {
  readonly schema: typeof SCHEMA;
  readonly scope: "control-handler-only";
  readonly measurement: {
    readonly networkLayer: "not-observed";
    readonly mediaRequests: null;
    readonly mediaBytes: null;
  };
  readonly operations: Readonly<Record<DirectEgressOperation, Readonly<OperationCounters>>>;
  readonly guard: {
    readonly killBlocked: number;
    readonly circuitBlocked: number;
    readonly serverFailures: number;
    readonly exceptions: number;
    readonly circuitOpened: number;
    readonly circuitProbes: number;
  };
  readonly circuit: {
    readonly state: "closed" | "open" | "half_open";
    readonly consecutiveFailures: number;
    readonly threshold: number;
    readonly cooldownMs: number;
    readonly openedAt: number | null;
    readonly retryAt: number | null;
  };
}

function emptyCounters(): OperationCounters {
  return {
    requests: 0,
    allowed: 0,
    completed: 0,
    failed: 0,
    killBlocked: 0,
    circuitBlocked: 0,
  };
}

function emptyState(): GuardState {
  return {
    operations: {
      plan: emptyCounters(),
      renew: emptyCounters(),
      stop: emptyCounters(),
    },
    killBlocked: 0,
    circuitBlocked: 0,
    serverFailures: 0,
    exceptions: 0,
    circuitOpened: 0,
    circuitProbes: 0,
    consecutiveFailures: 0,
    openedAt: null,
    probeInFlight: false,
  };
}

// 状态只属于当前 Worker 模块实例，不挂载到 globalThis，也不持久化到 D1。
let state = emptyState();

function isOperation(value: string): value is DirectEgressOperation {
  return value === "plan" || value === "renew" || value === "stop";
}

function isKillEnabled(env: Env): boolean {
  return (env as Env & { readonly MYTV_PILOT_KILL?: unknown }).MYTV_PILOT_KILL === "1";
}

function v2Error(status: number, code: string, message: string): Response {
  return json({ version: 2, error: { code, message } }, status);
}

function circuitSnapshot(now: number): {
  state: "closed" | "open" | "half_open";
  retryAt: number | null;
} {
  if (state.openedAt === null) return { state: "closed", retryAt: null };
  const retryAt = state.openedAt + DIRECT_EGRESS_COOLDOWN_MS;
  return {
    state: now >= retryAt ? "half_open" : "open",
    retryAt,
  };
}

function recordSuccess(wasProbe: boolean): void {
  state.consecutiveFailures = 0;
  if (wasProbe) {
    state.probeInFlight = false;
    state.openedAt = null;
  }
}

function recordFailure(wasProbe: boolean, now: number): void {
  if (wasProbe) {
    state.probeInFlight = false;
    state.consecutiveFailures = DIRECT_EGRESS_FAILURE_THRESHOLD;
    state.openedAt = now;
    state.circuitOpened += 1;
    return;
  }
  state.consecutiveFailures += 1;
  if (
    state.openedAt === null &&
    state.consecutiveFailures >= DIRECT_EGRESS_FAILURE_THRESHOLD
  ) {
    state.openedAt = now;
    state.circuitOpened += 1;
  }
}

function acquireCircuit(operation: DirectEgressOperation, now: number): "allow" | "probe" | "deny" {
  // stop 必须始终可执行，否则停签后无法清理既有租约。
  if (operation === "stop" || state.openedAt === null) return "allow";
  if (now - state.openedAt < DIRECT_EGRESS_COOLDOWN_MS) return "deny";
  if (state.probeInFlight) return "deny";
  state.probeInFlight = true;
  state.circuitProbes += 1;
  return "probe";
}

/**
 * 只读、脱敏的守卫快照。
 *
 * guardDirectEgress 只能看到经过控制面的调用与响应状态，无法观察 Worker
 * 平台、D1、其他模块或进程外网络活动。因此网络层媒体计数始终为 null，绝不
 * 把“未观测”写成实测 0；该快照不能替代网络层监控或现场零流量验收。
 */
export function readDirectEgressSnapshot(now = Date.now()): DirectEgressSnapshot {
  const operations = {} as Record<DirectEgressOperation, Readonly<OperationCounters>>;
  for (const operation of OPERATIONS) {
    operations[operation] = Object.freeze({ ...state.operations[operation] });
  }
  const circuit = circuitSnapshot(now);
  return {
    schema: SCHEMA,
    scope: "control-handler-only",
    measurement: {
      networkLayer: "not-observed",
      mediaRequests: null,
      mediaBytes: null,
    },
    operations: Object.freeze(operations),
    guard: {
      killBlocked: state.killBlocked,
      circuitBlocked: state.circuitBlocked,
      serverFailures: state.serverFailures,
      exceptions: state.exceptions,
      circuitOpened: state.circuitOpened,
      circuitProbes: state.circuitProbes,
    },
    circuit: {
      state: circuit.state,
      consecutiveFailures: state.consecutiveFailures,
      threshold: DIRECT_EGRESS_FAILURE_THRESHOLD,
      cooldownMs: DIRECT_EGRESS_COOLDOWN_MS,
      openedAt: state.openedAt,
      retryAt: circuit.retryAt,
    },
  };
}

/** 仅清空当前模块实例的内存计数与熔断状态。 */
export function resetDirectEgressState(): void {
  state = emptyState();
}

/**
 * 直连试点控制面守卫。
 *
 * - MYTV_PILOT_KILL 精确等于 "1" 时，除 stop 外一律在调用处理器前拒绝。
 * - 连续 5xx 或抛出异常会打开熔断；冷却期内 plan/renew 拒绝执行，冷却后只放行
 *   一个半开探测。stop 永远可在未级联依赖处理器时执行，用于撤销租约。
 * - 不修改 globalThis，不代理任何媒体请求，且不把未观测的网络流量计作 0。
 *   显式出站能力由静态依赖约束和网络层监控负责，不能仅靠本内存守卫证明。
 */
export async function guardDirectEgress(
  env: Env,
  operation: DirectEgressOperation,
  run: () => Promise<Response>,
): Promise<Response> {
  if (!isOperation(operation)) {
    return v2Error(400, "invalid_request", "不支持的试点操作");
  }

  const now = Date.now();
  const counters = state.operations[operation];
  counters.requests += 1;

  if (operation !== "stop" && isKillEnabled(env)) {
    counters.killBlocked += 1;
    state.killBlocked += 1;
    return v2Error(503, "strict_direct_unavailable", "直连试点已紧急停止");
  }

  const circuitDecision = acquireCircuit(operation, now);
  if (circuitDecision === "deny") {
    counters.circuitBlocked += 1;
    state.circuitBlocked += 1;
    return v2Error(503, "strict_direct_unavailable", "直连试点暂时不可用");
  }

  counters.allowed += 1;
  const trackCircuit = operation !== "stop";
  const wasProbe = circuitDecision === "probe";
  try {
    const response = await run();
    if (!(response instanceof Response)) {
      throw new TypeError("direct pilot handler did not return a Response");
    }
    if (response.status >= 500) {
      counters.failed += 1;
      state.serverFailures += 1;
      if (trackCircuit) recordFailure(wasProbe, Date.now());
    } else {
      counters.completed += 1;
      if (trackCircuit) recordSuccess(wasProbe);
    }
    return response;
  } catch {
    counters.failed += 1;
    state.exceptions += 1;
    if (trackCircuit) recordFailure(wasProbe, Date.now());
    return v2Error(500, "internal_error", "服务器内部错误");
  }
}
