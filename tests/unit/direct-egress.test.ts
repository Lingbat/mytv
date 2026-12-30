import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "../../src/worker/env";
import {
  DIRECT_EGRESS_COOLDOWN_MS,
  DIRECT_EGRESS_FAILURE_THRESHOLD,
  guardDirectEgress,
  readDirectEgressSnapshot,
  resetDirectEgressState,
} from "../../src/worker/lib/direct-egress";

const ROOT = process.cwd();
const DIRECT_EGRESS_MODULE = resolve(ROOT, "src/worker/lib/direct-egress.ts");
const DIRECT_PILOT_ROUTE = resolve(ROOT, "src/worker/routes/direct-pilot.ts");

type TestEnv = Env & {
  readonly MYTV_PILOT_KILL?: unknown;
};

function makeEnv(overrides: Record<string, unknown> = {}): TestEnv {
  return {
    DB: {} as D1Database,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    ...overrides,
  } as TestEnv;
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe("guardDirectEgress", () => {
  beforeEach(() => {
    resetDirectEgressState();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetDirectEgressState();
  });

  it("passes allowed control responses through unchanged and keeps network counts unobserved", async () => {
    const response = new Response(JSON.stringify({ version: 2, planId: "plan-1" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const run = vi.fn(async () => response);
    const env = makeEnv();

    const observed = await guardDirectEgress(env, "plan", run);

    expect(observed).toBe(response);
    expect(run).toHaveBeenCalledTimes(1);
    const snapshot = readDirectEgressSnapshot();
    expect(snapshot.schema).toBe("mytv.direct-egress.v1");
    expect(snapshot.scope).toBe("control-handler-only");
    expect(snapshot.measurement).toEqual({
      networkLayer: "not-observed",
      mediaRequests: null,
      mediaBytes: null,
    });
    expect(snapshot.operations.plan).toMatchObject({
      requests: 1,
      allowed: 1,
      completed: 1,
      failed: 0,
      killBlocked: 0,
      circuitBlocked: 0,
    });
    expect(snapshot.operations.renew.requests).toBe(0);
    expect(snapshot.operations.stop.requests).toBe(0);
    expect(JSON.stringify(snapshot)).not.toContain("plan-1");
    expect(Object.isFrozen(snapshot.operations)).toBe(true);
    expect(Object.isFrozen(snapshot.operations.plan)).toBe(true);
  });

  it("honors only the literal MYTV_PILOT_KILL value and lets stop proceed", async () => {
    const allowedValues: unknown[] = [undefined, "", "0", "true", " 1", "1 ", "01", 1];
    for (const value of allowedValues) {
      resetDirectEgressState();
      const run = vi.fn(async () => new Response("allowed", { status: 200 }));
      const response = await guardDirectEgress(
        makeEnv({ MYTV_PILOT_KILL: value }),
        "plan",
        run,
      );
      expect(response.status, String(value)).toBe(200);
      expect(run, String(value)).toHaveBeenCalledTimes(1);
    }

    resetDirectEgressState();
    for (const operation of ["plan", "renew"] as const) {
      const run = vi.fn(async () => new Response("must-not-run", { status: 200 }));
      const response = await guardDirectEgress(
        makeEnv({ MYTV_PILOT_KILL: "1" }),
        operation,
        run,
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(run).not.toHaveBeenCalled();
      await expect(bodyOf(response)).resolves.toEqual({
        version: 2,
        error: {
          code: "strict_direct_unavailable",
          message: "直连试点已紧急停止",
        },
      });
    }

    const stopResponse = new Response(JSON.stringify({ version: 2, ok: true }), { status: 200 });
    const stopRun = vi.fn(async () => stopResponse);
    const stopped = await guardDirectEgress(
      makeEnv({ MYTV_PILOT_KILL: "1" }),
      "stop",
      stopRun,
    );
    expect(stopped).toBe(stopResponse);
    expect(stopRun).toHaveBeenCalledTimes(1);
    const snapshot = readDirectEgressSnapshot();
    expect(snapshot.guard.killBlocked).toBe(2);
    expect(snapshot.operations.plan.killBlocked).toBe(1);
    expect(snapshot.operations.renew.killBlocked).toBe(1);
    expect(snapshot.operations.stop.killBlocked).toBe(0);
  });

  it("opens on consecutive 5xx responses, rejects plan/renew, and allows a single half-open probe", async () => {
    let now = 1_893_456_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const env = makeEnv();

    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD; index += 1) {
      const run = vi.fn(async () => new Response("upstream unavailable", { status: 503 }));
      const response = await guardDirectEgress(env, "plan", run);
      expect(response.status).toBe(503);
      expect(run).toHaveBeenCalledTimes(1);
    }

    let snapshot = readDirectEgressSnapshot();
    expect(snapshot.circuit).toMatchObject({
      state: "open",
      consecutiveFailures: DIRECT_EGRESS_FAILURE_THRESHOLD,
      threshold: DIRECT_EGRESS_FAILURE_THRESHOLD,
      cooldownMs: DIRECT_EGRESS_COOLDOWN_MS,
      openedAt: now,
      retryAt: now + DIRECT_EGRESS_COOLDOWN_MS,
    });

    const blockedPlan = vi.fn(async () => new Response("blocked", { status: 200 }));
    const blockedRenew = vi.fn(async () => new Response("blocked", { status: 200 }));
    const planDenied = await guardDirectEgress(env, "plan", blockedPlan);
    const renewDenied = await guardDirectEgress(env, "renew", blockedRenew);
    expect(planDenied.status).toBe(503);
    expect(renewDenied.status).toBe(503);
    expect(blockedPlan).not.toHaveBeenCalled();
    expect(blockedRenew).not.toHaveBeenCalled();

    const stopRun = vi.fn(async () => new Response(JSON.stringify({ version: 2, ok: true })));
    const stopResponse = await guardDirectEgress(env, "stop", stopRun);
    expect(stopResponse.status).toBe(200);
    expect(stopRun).toHaveBeenCalledTimes(1);

    now += DIRECT_EGRESS_COOLDOWN_MS - 1;
    const stillBlocked = vi.fn(async () => new Response("blocked"));
    expect((await guardDirectEgress(env, "plan", stillBlocked)).status).toBe(503);
    expect(stillBlocked).not.toHaveBeenCalled();

    now += 1;
    let releaseProbe!: (response: Response) => void;
    const probeResponse = new Promise<Response>((resolvePromise) => {
      releaseProbe = resolvePromise;
    });
    const probeRun = vi.fn(() => probeResponse);
    const probe = guardDirectEgress(env, "plan", probeRun);
    await Promise.resolve();
    expect(probeRun).toHaveBeenCalledTimes(1);

    const concurrent = vi.fn(async () => new Response("concurrent"));
    expect((await guardDirectEgress(env, "renew", concurrent)).status).toBe(503);
    expect(concurrent).not.toHaveBeenCalled();

    releaseProbe(new Response(JSON.stringify({ version: 2, planId: "recovered" }), { status: 200 }));
    expect((await probe).status).toBe(200);
    snapshot = readDirectEgressSnapshot();
    expect(snapshot.circuit.state).toBe("closed");
    expect(snapshot.circuit.consecutiveFailures).toBe(0);
    expect(snapshot.circuit.openedAt).toBeNull();
    expect(snapshot.circuit.retryAt).toBeNull();
    expect(snapshot.guard.circuitOpened).toBe(1);
    expect(snapshot.guard.circuitProbes).toBe(1);
    expect(snapshot.guard.circuitBlocked).toBe(4);

    const recovered = vi.fn(async () => new Response("ok"));
    expect((await guardDirectEgress(env, "plan", recovered)).status).toBe(200);
  });

  it("keeps stop independent from the issuance circuit", async () => {
    const env = makeEnv();
    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD - 1; index += 1) {
      await guardDirectEgress(env, "plan", async () => new Response("down", { status: 503 }));
    }
    const stopFailure = await guardDirectEgress(env, "stop", async () =>
      new Response("stop failed", { status: 503 }),
    );
    expect(stopFailure.status).toBe(503);
    let snapshot = readDirectEgressSnapshot();
    expect(snapshot.circuit.state).toBe("closed");
    expect(snapshot.circuit.consecutiveFailures).toBe(DIRECT_EGRESS_FAILURE_THRESHOLD - 1);
    expect(snapshot.operations.stop.failed).toBe(1);

    const stopSuccess = await guardDirectEgress(env, "stop", async () =>
      new Response(JSON.stringify({ version: 2, ok: true }), { status: 200 }),
    );
    expect(stopSuccess.status).toBe(200);
    snapshot = readDirectEgressSnapshot();
    expect(snapshot.circuit.consecutiveFailures).toBe(DIRECT_EGRESS_FAILURE_THRESHOLD - 1);
    expect(snapshot.circuit.state).toBe("closed");
  });

  it("reopens immediately when a half-open probe fails", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const env = makeEnv();
    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD; index += 1) {
      await guardDirectEgress(env, "plan", async () => new Response("down", { status: 502 }));
    }
    now += DIRECT_EGRESS_COOLDOWN_MS;
    await guardDirectEgress(env, "plan", async () => new Response("still down", { status: 504 }));

    const snapshot = readDirectEgressSnapshot();
    expect(snapshot.circuit.state).toBe("open");
    expect(snapshot.circuit.openedAt).toBe(now);
    expect(snapshot.circuit.retryAt).toBe(now + DIRECT_EGRESS_COOLDOWN_MS);
    expect(snapshot.guard.circuitOpened).toBe(2);

    const denied = vi.fn(async () => new Response("denied"));
    expect((await guardDirectEgress(env, "plan", denied)).status).toBe(503);
    expect(denied).not.toHaveBeenCalled();
  });

  it("does not treat client errors as outages and sanitizes thrown failures", async () => {
    const env = makeEnv();
    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD - 1; index += 1) {
      await guardDirectEgress(env, "plan", async () => new Response("bad", { status: 500 }));
    }
    const invalid = await guardDirectEgress(
      env,
      "plan",
      async () =>
        new Response(JSON.stringify({ version: 2, error: { code: "invalid_request" } }), {
          status: 400,
        }),
    );
    expect(invalid.status).toBe(400);
    expect(readDirectEgressSnapshot().circuit.consecutiveFailures).toBe(0);
    expect(readDirectEgressSnapshot().circuit.state).toBe("closed");

    const secret = "synthetic-secret-that-must-not-leak";
    for (let index = 0; index < DIRECT_EGRESS_FAILURE_THRESHOLD; index += 1) {
      const response = await guardDirectEgress(env, "plan", async () => {
        throw new Error(secret);
      });
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text)).toEqual({
        version: 2,
        error: { code: "internal_error", message: "服务器内部错误" },
      });
    }
    const snapshot = readDirectEgressSnapshot();
    expect(snapshot.guard.exceptions).toBe(DIRECT_EGRESS_FAILURE_THRESHOLD);
    expect(snapshot.circuit.state).toBe("open");
    expect(JSON.stringify(snapshot)).not.toContain(secret);
  });

  it("does not modify globalThis or call any explicit zero-byte outbound surface", async () => {
    const descriptorsBefore = new Map(
      ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"].map((name) => [
        name,
        Object.getOwnPropertyDescriptor(globalThis, name),
      ]),
    );
    // These stubs model explicit egress bindings that would accept even a
    // zero-byte HEAD/Range probe if the control path reached them.
    const assetsFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const bridgeFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const resolverFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const env = makeEnv({
      ASSETS: { fetch: assetsFetch } as unknown as Fetcher,
      HGHUB_BRIDGE: { fetch: bridgeFetch } as unknown as Fetcher,
      LX_RESOLVER: { fetch: resolverFetch } as unknown as Fetcher,
    });

    await guardDirectEgress(env, "plan", async () =>
      new Response(JSON.stringify({ version: 2, planId: "plan-no-egress" }), { status: 200 }),
    );
    await guardDirectEgress(makeEnv({ MYTV_PILOT_KILL: "1" }), "renew", async () =>
      new Response("must-not-run"),
    );
    await guardDirectEgress(env, "renew", async () => {
      throw new Error("synthetic handler failure");
    });

    expect(assetsFetch).not.toHaveBeenCalled();
    expect(bridgeFetch).not.toHaveBeenCalled();
    expect(resolverFetch).not.toHaveBeenCalled();
    for (const [name, descriptor] of descriptorsBefore) {
      expect(Object.getOwnPropertyDescriptor(globalThis, name), name).toEqual(descriptor);
    }
  });
});

type StaticFinding = {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly symbol: string;
};

type StaticToken = {
  readonly kind: "identifier" | "string" | "number" | "punct";
  readonly value: string;
  readonly line: number;
};

const FORBIDDEN_CALLS = new Set([
  "fetch",
  "safeFetch",
  "fetchUpstream",
  "proxyFetch",
  "connect",
  "sendBeacon",
]);
const FORBIDDEN_CONSTRUCTORS = new Set(["WebSocket", "XMLHttpRequest", "EventSource"]);
const FORBIDDEN_BINDING_PROPERTIES = new Set([
  "HGHUB_BRIDGE",
  "LX_RESOLVER",
  "HGHUB_URL",
  "LX_RESOLVER_URL",
  "ASSETS",
]);
const ASSIGNMENT_OPERATORS = new Set([
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "??=",
  "||=",
  "&&=",
  "&=",
  "|=",
  "^=",
  "<<=",
  ">>=",
  ">>>=",
]);
const MULTI_CHAR_PUNCTUATION = [
  ">>>=",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "??=",
  "||=",
  "&&=",
  "===",
  "!==",
  "...",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "++",
  "--",
  "&&",
  "||",
  "??",
  "?.",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
  ">>",
];
const BLOCKED_MODULE_BASENAME = /^(?:proxy|hpp|hghub|bridge|safe-fetch|upstream|lx-resolver)(?:\.|$)/i;

function tokenizeSource(source: string): StaticToken[] {
  const tokens: StaticToken[] = [];
  let index = 0;
  let line = 1;

  const advance = (count = 1): void => {
    for (let offset = 0; offset < count; offset += 1) {
      if (source[index] === "\n") line += 1;
      index += 1;
    }
  };

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    if (/\s/.test(char)) {
      advance();
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") advance();
      continue;
    }
    if (char === "/" && next === "*") {
      advance(2);
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) advance();
      if (index < source.length) advance(2);
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      const startLine = line;
      let value = "";
      advance();
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\" && index + 1 < source.length) {
          advance();
          const escaped = source[index];
          value += escaped === "n" ? "\n" : escaped;
          advance();
          continue;
        }
        value += source[index];
        advance();
      }
      if (index < source.length) advance();
      tokens.push({ kind: "string", value, line: startLine });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const startLine = line;
      let value = "";
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) {
        value += source[index];
        advance();
      }
      tokens.push({ kind: "identifier", value, line: startLine });
      continue;
    }
    if (/[0-9]/.test(char)) {
      const startLine = line;
      let value = "";
      while (index < source.length && /[0-9A-Fa-f_xXobOBn.]/.test(source[index])) {
        value += source[index];
        advance();
      }
      tokens.push({ kind: "number", value, line: startLine });
      continue;
    }

    const operator = MULTI_CHAR_PUNCTUATION.find((candidate) =>
      source.startsWith(candidate, index),
    );
    if (operator) {
      tokens.push({ kind: "punct", value: operator, line });
      advance(operator.length);
      continue;
    }
    tokens.push({ kind: "punct", value: char, line });
    advance();
  }

  return tokens;
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const jsAdjusted = base.endsWith(".js") ? base.slice(0, -3) : null;
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
    ...(jsAdjusted ? [jsAdjusted, `${jsAdjusted}.ts`, `${jsAdjusted}.tsx`] : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && candidate.endsWith(".ts")) return candidate;
  }
  return null;
}

function findingAt(
  file: string,
  token: StaticToken,
  rule: string,
  symbol: string,
): StaticFinding {
  return { file, line: token.line, rule, symbol };
}

function nextNonTypeImportEnd(tokens: StaticToken[], start: number): number {
  let index = start;
  while (index < tokens.length && tokens[index].value !== ";") index += 1;
  return index;
}

function scanSourceText(
  source: string,
  filePath: string,
  displayFile: string,
): { findings: StaticFinding[]; runtimeImports: string[] } {
  const tokens = tokenizeSource(source);
  const findings: StaticFinding[] = [];
  const runtimeImports: string[] = [];
  const forbiddenImportedNames = new Set<string>();
  const importTokenOffsets = new Set<number>();

  const processModule = (specifierToken: StaticToken, declarationToken: StaticToken): void => {
    const specifier = specifierToken.value;
    if (!specifier.startsWith(".")) {
      findings.push(
        findingAt(displayFile, declarationToken, "external_import", specifier),
      );
      return;
    }
    if (BLOCKED_MODULE_BASENAME.test(specifier.split("/").pop() ?? specifier)) {
      findings.push(
        findingAt(displayFile, declarationToken, "blocked_module_import", specifier),
      );
    }
    const target = resolveRelativeModule(filePath, specifier);
    if (!target) {
      findings.push(
        findingAt(displayFile, declarationToken, "unresolved_import", specifier),
      );
      return;
    }
    runtimeImports.push(target);
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "identifier") continue;

    if (token.value === "import") {
      if (tokens[index + 1]?.value === "(") {
        findings.push(
          findingAt(displayFile, token, "dynamic_import", "import()"),
        );
        continue;
      }
      let cursor = index + 1;
      let typeOnly = false;
      if (tokens[cursor]?.value === "type") {
        typeOnly = true;
        cursor += 1;
      }
      const end = nextNonTypeImportEnd(tokens, index + 1);
      let fromIndex = cursor;
      while (fromIndex < end && tokens[fromIndex].value !== "from") fromIndex += 1;
      const specifierToken =
        tokens[cursor]?.kind === "string"
          ? tokens[cursor]
          : fromIndex < end && tokens[fromIndex + 1]?.kind === "string"
            ? tokens[fromIndex + 1]
            : null;
      for (let mark = index; mark <= end && mark < tokens.length; mark += 1) {
        importTokenOffsets.add(mark);
      }
      if (typeOnly || !specifierToken) continue;

      for (let bindingIndex = cursor; bindingIndex < fromIndex; bindingIndex += 1) {
        const binding = tokens[bindingIndex];
        if (binding.kind !== "identifier") continue;
        if (FORBIDDEN_CALLS.has(binding.value) || FORBIDDEN_CONSTRUCTORS.has(binding.value)) {
          forbiddenImportedNames.add(binding.value);
        }
        if (tokens[bindingIndex + 1]?.value === "as") {
          const alias = tokens[bindingIndex + 2];
          if (
            alias?.kind === "identifier" &&
            (FORBIDDEN_CALLS.has(binding.value) || FORBIDDEN_CONSTRUCTORS.has(binding.value))
          ) {
            forbiddenImportedNames.add(alias.value);
          }
        }
      }
      processModule(specifierToken, token);
      index = Math.min(end, tokens.length - 1);
      continue;
    }

    if (token.value === "export") {
      let cursor = index + 1;
      let typeOnly = false;
      if (tokens[cursor]?.value === "type") {
        typeOnly = true;
        cursor += 1;
      }
      if (!typeOnly && (tokens[cursor]?.value === "{" || tokens[cursor]?.value === "*")) {
        const end = nextNonTypeImportEnd(tokens, cursor);
        let fromIndex = cursor;
        while (fromIndex < end && tokens[fromIndex].value !== "from") fromIndex += 1;
        if (fromIndex < end && tokens[fromIndex + 1]?.kind === "string") {
          processModule(tokens[fromIndex + 1], token);
        }
      }
    }
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (importTokenOffsets.has(index)) continue;

    if (token.kind === "identifier") {
      if (
        FORBIDDEN_CALLS.has(token.value) ||
        forbiddenImportedNames.has(token.value)
      ) {
        findings.push(
          findingAt(displayFile, token, "outbound_call", token.value),
        );
      }
      if (token.value === "require" && tokens[index + 1]?.value === "(") {
        findings.push(
          findingAt(displayFile, token, "dynamic_import", "require()"),
        );
      }
      if (token.value === "new") {
        const constructor = tokens[index + 1];
        if (
          constructor?.kind === "identifier" &&
          (FORBIDDEN_CONSTRUCTORS.has(constructor.value) ||
            forbiddenImportedNames.has(constructor.value))
        ) {
          findings.push(
            findingAt(
              displayFile,
              constructor,
              "outbound_constructor",
              constructor.value,
            ),
          );
        }
      }
      if (token.value === "globalThis") {
        const dot = tokens[index + 1];
        const property = tokens[index + 2];
        const operator = tokens[index + 3];
        if (
          dot?.value === "." &&
          property?.kind === "identifier" &&
          operator &&
          ASSIGNMENT_OPERATORS.has(operator.value)
        ) {
          findings.push(
            findingAt(
              displayFile,
              token,
              "global_this_mutation",
              `globalThis.${property.value}`,
            ),
          );
        }
        const bracket = tokens[index + 1];
        const key = tokens[index + 2];
        const close = tokens[index + 3];
        const bracketOperator = tokens[index + 4];
        if (
          bracket?.value === "[" &&
          key?.kind === "string" &&
          close?.value === "]" &&
          bracketOperator &&
          ASSIGNMENT_OPERATORS.has(bracketOperator.value)
        ) {
          findings.push(
            findingAt(
              displayFile,
              token,
              "global_this_mutation",
              `globalThis[${JSON.stringify(key.value)}]`,
            ),
          );
        }
        if (
          tokens[index - 1]?.value === "." &&
          (tokens[index - 2]?.value === "defineProperty" ||
            tokens[index - 2]?.value === "defineProperties" ||
            tokens[index - 2]?.value === "assign")
        ) {
          findings.push(
            findingAt(
              displayFile,
              token,
              "global_this_mutation",
              `Object.${tokens[index - 2].value}(globalThis)`,
            ),
          );
        }
      }
    }

    if (token.value === ".") {
      const property = tokens[index + 1];
      if (
        property?.kind === "identifier" &&
        FORBIDDEN_BINDING_PROPERTIES.has(property.value)
      ) {
        findings.push(
          findingAt(
            displayFile,
            property,
            "outbound_binding",
            property.value,
          ),
        );
      }
    }
    if (
      token.value === "[" &&
      tokens[index + 1]?.kind === "string" &&
      tokens[index + 2]?.value === "]" &&
      FORBIDDEN_BINDING_PROPERTIES.has(tokens[index + 1].value)
    ) {
      findings.push(
        findingAt(
          displayFile,
          tokens[index + 1],
          "outbound_binding",
          tokens[index + 1].value,
        ),
      );
    }
    if (
      token.kind === "string" &&
      (token.value.startsWith("/p/") || token.value.startsWith("/api/proxy"))
    ) {
      findings.push(
        findingAt(displayFile, token, "legacy_proxy_path", token.value),
      );
    }
  }

  return { findings, runtimeImports };
}

function scanSourceFile(filePath: string): { findings: StaticFinding[]; runtimeImports: string[] } {
  return scanSourceText(
    readFileSync(filePath, "utf8"),
    filePath,
    relative(ROOT, filePath),
  );
}

function scanControlGraph(entry: string): StaticFinding[] {
  const pending = [entry];
  const seen = new Set<string>();
  const findings: StaticFinding[] = [];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    const scanned = scanSourceFile(current);
    findings.push(...scanned.findings);
    pending.push(...scanned.runtimeImports);
  }
  return findings;
}

describe("direct-pilot static dependency boundary", () => {
  it("allows D1 usage and rejects fetch, network, proxy and globalThis mutation", () => {
    const fixturePath = resolve(ROOT, "src/worker/routes/__direct_egress_fixture__.ts");
    const allowed = `
      import type { Env } from "../env";
      export async function handler(env: Env): Promise<Response> {
        const row = await env.DB.prepare("SELECT 1").bind(1).first<{ value: number }>();
        await env.DB.batch([]);
        return new Response(JSON.stringify({ row }), { status: 200 });
      }
    `;
    expect(scanSourceText(allowed, fixturePath, "allowed-fixture.ts").findings).toEqual([]);

    const forbiddenCases: Array<[string, string]> = [
      [`export const run = () => fetch("https://media.example/a");`, "outbound_call"],
      [`export const probe = () => fetch("https://media.example/a", { method: "HEAD" });`, "outbound_call"],
      [`export const run = (env: any) => env.ASSETS.fetch(new Request("https://x"));`, "outbound_call"],
      [`export const run = (env: any) => env.HGHUB_BRIDGE.fetch("https://x");`, "outbound_call"],
      [`export const probe = (env: any) => env.LX_RESOLVER.fetch("https://media.example/a", { headers: { Range: "bytes=0-0" } });`, "outbound_call"],
      [`import { safeFetch } from "./safe-fetch"; export const run = () => safeFetch("/x");`, "blocked_module_import"],
      [`import { connect } from "cloudflare:sockets"; export const run = () => connect("x");`, "external_import"],
      [`export const run = () => new WebSocket("wss://x");`, "outbound_constructor"],
      [`export function mutate() { globalThis.fetch = async () => new Response("x"); }`, "global_this_mutation"],
      [`export const legacy = "/p/synthetic-token";`, "legacy_proxy_path"],
    ];
    for (const [source, expectedRule] of forbiddenCases) {
      const findings = scanSourceText(source, fixturePath, "forbidden-fixture.ts").findings;
      expect(findings.some((finding) => finding.rule === expectedRule), source).toBe(true);
    }
  });

  it("keeps direct-egress itself free of outbound and globalThis surfaces", () => {
    expect(scanControlGraph(DIRECT_EGRESS_MODULE)).toEqual([]);
    const tokens = tokenizeSource(readFileSync(DIRECT_EGRESS_MODULE, "utf8"));
    expect(tokens.some((token) => token.kind === "identifier" && token.value === "globalThis")).toBe(false);
  });

  it("keeps the integrated direct-pilot control handler dependency graph free of network and proxy calls", () => {
    expect(scanControlGraph(DIRECT_PILOT_ROUTE)).toEqual([]);
  });
});
