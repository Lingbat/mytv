import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as publicApi from "./quickjs-search.mjs";

const sourceUrl = new URL("./quickjs-search.mjs", import.meta.url);
const originalSource = await readFile(sourceUrl, "utf8");
assert.doesNotMatch(originalSource, /from\s+["']node:(?:fs|http|https|net|tls|dgram|child_process)["']/);
assert.doesNotMatch(originalSource, /process\.argv|readFileSync|fetch\(/);

const importUrls = new Map([
  ["@jitl/quickjs-singlefile-browser-release-sync", import.meta.resolve("@jitl/quickjs-singlefile-browser-release-sync")],
  ["quickjs-emscripten-core", import.meta.resolve("quickjs-emscripten-core")],
]);
let transformedSource = originalSource;
for (const [specifier, url] of importUrls) {
  const needle = JSON.stringify(specifier);
  assert.equal(transformedSource.split(needle).length - 1, 1);
  transformedSource = transformedSource.replace(needle, JSON.stringify(url));
}
// In-memory only: expose private helpers for fixed resource/sandbox probes without adding public exports.
transformedSource += "\nexport { LIMITS, runGuest };\n";
const lab = await import(`data:text/javascript;base64,${Buffer.from(transformedSource).toString("base64")}`);

async function expectRejectCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    return true;
  });
}

function expectThrowCode(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code);
    return true;
  });
}

assert.deepEqual(Object.keys(publicApi).sort(), ["search"]);
const { search } = publicApi;

const expectedPage1 = {
  items: [
    { id: "mytv-synthetic-001", title: "MyTV 合成目录：星港信号" },
    { id: "mytv-synthetic-002", title: "MyTV 合成目录：星港回声" },
    { id: "mytv-synthetic-003", title: "MyTV 合成目录：星港航线" },
  ],
  more: true,
};
const expectedPage2 = {
  items: [
    { id: "mytv-synthetic-004", title: "MyTV 合成目录：星港档案" },
    { id: "mytv-synthetic-005", title: "MyTV 合成目录：星港现场" },
  ],
  more: false,
};
assert.deepEqual(await search({ keyword: "星港", page: 1 }), expectedPage1);
assert.deepEqual(await search({ keyword: " 星港 ", page: 2 }), expectedPage2);
assert.deepEqual(await search({ keyword: "星港", page: 3 }), { items: [], more: false });
assert.deepEqual(await search({ keyword: "不存在", page: 1 }), { items: [], more: false });
assert.deepEqual(await search({ keyword: `'); throw new Error("injected"); //`, page: 1 }), { items: [], more: false });
assert.deepEqual(await search({ keyword: "MYTV", page: 3 }), {
  items: [
    { id: "mytv-synthetic-007", title: "MyTV 合成目录：海岸回声" },
    { id: "mytv-synthetic-008", title: "MyTV 合成目录：海岸航线" },
    { id: "mytv-synthetic-009", title: "MyTV 合成目录：远山来信" },
  ],
  more: false,
});
assert.deepEqual(await search({ keyword: "mytv", page: 1 }), await search({ keyword: "MyTV", page: 1 }));

const invalidInputs = [
  null,
  undefined,
  [],
  new Map(),
  "星港",
  { keyword: "星港" },
  { page: 1 },
  { keyword: "星港", page: 0 },
  { keyword: "星港", page: 51 },
  { keyword: "星港", page: 1.5 },
  { keyword: "星港", page: "1" },
  { keyword: "", page: 1 },
  { keyword: "   ", page: 1 },
  { keyword: "a".repeat(65), page: 1 },
  { keyword: "星\n港", page: 1 },
  { keyword: "星港", page: 1, code: "while (true) {}" },
  { keyword: "星港", page: 1, path: "/tmp/private" },
  { keyword: "星港", page: 1, url: "https://example.invalid" },
];
for (const input of invalidInputs) await expectRejectCode(search(input), "invalid_input");
const accessorInput = Object.defineProperty({ page: 1 }, "keyword", {
  enumerable: true,
  get() {
    throw new Error("accessor must not run");
  },
});
await expectRejectCode(search(accessorInput), "invalid_input");
assert.deepEqual(await search(Object.assign(Object.create(null), { keyword: "星港", page: 1 })), expectedPage1);

const sandboxProbe = `JSON.stringify([
  "fetch", "XMLHttpRequest", "WebSocket", "importScripts", "process", "require",
  "Deno", "Bun", "std", "os", "readFile", "readFileSync", "writeFile", "writeFileSync",
  "load", "module", "exports", "Worker", "setTimeout", "quit", "exit"
].filter(name => typeof globalThis[name] !== "undefined"))`;
assert.equal(lab.runGuest(sandboxProbe), "[]");

assert.deepEqual(await lab.search({ keyword: "星港", page: 1 }), expectedPage1);

expectThrowCode(() => lab.runGuest(`(() => { while (true) {} })()`), "timeout");
assert.deepEqual(await lab.search({ keyword: "星港", page: 1 }), expectedPage1);
expectThrowCode(() => lab.runGuest(`(() => new ArrayBuffer(32 * 1024 * 1024))()`), "memory_limit");
assert.deepEqual(await lab.search({ keyword: "星港", page: 1 }), expectedPage1);
expectThrowCode(() => lab.runGuest(`(() => { const recurse = () => recurse(); return recurse(); })()`), "stack_limit");
assert.deepEqual(await lab.search({ keyword: "星港", page: 1 }), expectedPage1);
expectThrowCode(() => lab.runGuest(`"x".repeat(${lab.LIMITS.maxOutputBytes + 1})`), "output_limit");
assert.deepEqual(await lab.search({ keyword: "星港", page: 1 }), expectedPage1);

const burst = await Promise.allSettled(
  Array.from({ length: 8 }, () => search({ keyword: "星港", page: 1 })),
);
assert.equal(burst.filter(result => result.status === "fulfilled").length, 2);
assert.equal(burst.filter(result => result.status === "rejected" && result.reason.code === "busy").length, 6);
assert.deepEqual(await search({ keyword: "星港", page: 1 }), expectedPage1);

await expectRejectCode(search({ keyword: "星港", page: 2 }, "mytv-original-search-v999"), "unsupported_version");
await expectRejectCode(search({ keyword: "星港", page: 2 }, 2), "unsupported_version");
await expectRejectCode(search({ keyword: "星港", page: 2 }, null), "unsupported_version");
assert.deepEqual(await search({ keyword: "星港", page: 2 }), expectedPage2);
assert.deepEqual(await search({ keyword: "星港", page: 2 }, "mytv-original-search-v1"), expectedPage2);

console.log("QuickJS built-in search passed: pagination, bounded input/output, sandbox, "
  + "real timeout/memory/stack, concurrency 2, version rejection and recovery");
