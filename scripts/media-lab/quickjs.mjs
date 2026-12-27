// Offline host feasibility only. No external code, file loader, network or secrets.
import assert from "node:assert/strict";
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

const start = performance.now();
const wasm = await newQuickJSWASMModuleFromVariant(variant);
const loaded = performance.now();

function check(source, timeoutMs = 200) {
  const runtime = wasm.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = performance.now() + timeoutMs;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();
  try {
    const result = vm.evalCode(source, "synthetic-rule.js");
    const handle = result.error ?? result.value;
    try {
      if (result.error) throw new Error(vm.dump(handle).message);
      return vm.getString(handle);
    } finally {
      handle.dispose();
    }
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

// Exercise an original miniature rule, not a full drpy host implementation.
const fixture = `
  if (typeof fetch !== "undefined" || typeof process !== "undefined")
    throw Error("unexpected host access");
  const rule = {
    category: () => ["demo"],
    search: (category, query) => category === "demo" && query === "sample" ? [1] : [],
    detail: id => id === 1 ? ["episode"] : [],
    play: name => name === "episode" ? "fixture:synthetic" : null
  };
  const ids = rule.search(rule.category()[0], "sample");
  rule.play(rule.detail(ids[0])[0]);
`;
for (let i = 0; i < 20; i++) assert.equal(check(fixture), "fixture:synthetic");
const done = performance.now();
assert.throws(() => check("while (true) {}", 30), /interrupted/i);
assert.throws(() => check("new ArrayBuffer(32 * 1024 * 1024)"), /memory|allocation/i);
assert.equal(check(fixture), "fixture:synthetic");
console.log({ wasmInitMs: loaded - start, meanFreshContextMs: (done - loaded) / 20,
  timeoutAndMemoryRecovery: true, processRssMiB: process.memoryUsage().rss / 2 ** 20 });
