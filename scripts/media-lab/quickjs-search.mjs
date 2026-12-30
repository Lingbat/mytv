// MyTV 0.18.1 J1 local built-in QuickJS search only. No external code, loader, network or credentials.
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

const RULE_VERSION = "mytv-original-search-v1";
const LIMITS = Object.freeze({
  memoryBytes: 8 * 1024 * 1024,
  stackBytes: 256 * 1024,
  timeoutMs: 200,
  maxKeywordChars: 64,
  maxKeywordBytes: 256,
  minPage: 1,
  maxPage: 50,
  pageSize: 3,
  maxOutputBytes: 8 * 1024,
  maxActive: 2,
});
const FILENAME = "mytv-original-search-v1.js";

const RULE_PROGRAM = String.raw`
(() => {
  "use strict";
  const CATALOG = Object.freeze([
    { id: "mytv-synthetic-001", title: "MyTV 合成目录：星港信号" },
    { id: "mytv-synthetic-002", title: "MyTV 合成目录：星港回声" },
    { id: "mytv-synthetic-003", title: "MyTV 合成目录：星港航线" },
    { id: "mytv-synthetic-004", title: "MyTV 合成目录：星港档案" },
    { id: "mytv-synthetic-005", title: "MyTV 合成目录：星港现场" },
    { id: "mytv-synthetic-006", title: "MyTV 合成目录：海岸信号" },
    { id: "mytv-synthetic-007", title: "MyTV 合成目录：海岸回声" },
    { id: "mytv-synthetic-008", title: "MyTV 合成目录：海岸航线" },
    { id: "mytv-synthetic-009", title: "MyTV 合成目录：远山来信" }
  ].map(item => Object.freeze(item)));
  const PAGE_SIZE = 3;

  function search(keyword, page) {
    if (typeof keyword !== "string" || !Number.isInteger(page) || page < 1)
      throw new Error("invalid arguments");
    const needle = keyword.toLowerCase();
    const matches = [];
    for (const item of CATALOG)
      if (item.title.toLowerCase().includes(needle)) matches.push(item);
    const start = (page - 1) * PAGE_SIZE;
    const items = [];
    for (let index = start; index < matches.length && index < start + PAGE_SIZE; index++)
      items.push({ id: matches[index].id, title: matches[index].title });
    return JSON.stringify({ items, more: start + PAGE_SIZE < matches.length });
  }

  return search;
})()
`;

const fail = (code, message = code) => Object.assign(new Error(message), {
  name: "QuickJsSearchError",
  code,
});

function classify(message) {
  if (/interrupted|timed out|timeout/i.test(message)) return fail("timeout", "rule execution timed out");
  if (/out of memory|\boom\b|allocation|memory/i.test(message)) return fail("memory_limit", "rule memory limit exceeded");
  if (/stack/i.test(message)) return fail("stack_limit", "rule stack limit exceeded");
  return fail("rule_error", "rule execution failed");
}

function guestFailure(vm, handle) {
  try {
    const detail = vm.dump(handle);
    return classify(String(detail?.message ?? detail ?? ""));
  } catch {
    return fail("rule_error", "rule execution failed");
  }
}

function hostFailure(error) {
  return error?.code ? error : classify(String(error?.message ?? error ?? ""));
}

function validateInput(input) {
  const invalid = () => fail("invalid_input", "invalid search input");
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid();
  let prototype;
  let keys;
  let keywordDescriptor;
  let pageDescriptor;
  try {
    prototype = Object.getPrototypeOf(input);
    keys = Reflect.ownKeys(input);
    keywordDescriptor = Object.getOwnPropertyDescriptor(input, "keyword");
    pageDescriptor = Object.getOwnPropertyDescriptor(input, "page");
  } catch {
    throw invalid();
  }
  if ((prototype !== Object.prototype && prototype !== null)
      || keys.length !== 2 || !keys.includes("keyword") || !keys.includes("page")
      || !keywordDescriptor || !Object.hasOwn(keywordDescriptor, "value")
      || !pageDescriptor || !Object.hasOwn(pageDescriptor, "value")) {
    throw invalid();
  }

  const rawKeyword = keywordDescriptor.value;
  const page = pageDescriptor.value;
  if (typeof rawKeyword !== "string" || rawKeyword.length > LIMITS.maxKeywordChars
      || /[\u0000-\u001f\u007f]/.test(rawKeyword)) {
    throw invalid();
  }
  const keyword = rawKeyword.trim();
  if (!keyword || keyword.length > LIMITS.maxKeywordChars
      || Buffer.byteLength(keyword, "utf8") > LIMITS.maxKeywordBytes) {
    throw invalid();
  }
  if (!Number.isSafeInteger(page) || page < LIMITS.minPage || page > LIMITS.maxPage) {
    throw invalid();
  }
  return { keyword, page };
}

function safeDispose(handle) {
  try {
    handle.dispose();
  } catch {
    // A failed QuickJS runtime is discarded and never reused.
  }
}

function runGuest(program, args = []) {
  let runtime;
  let vm;
  const handles = [];
  try {
    runtime = wasm.newRuntime();
    const deadline = performance.now() + LIMITS.timeoutMs;
    runtime.setMemoryLimit(LIMITS.memoryBytes);
    runtime.setMaxStackSize(LIMITS.stackBytes);
    runtime.setInterruptHandler(() => performance.now() >= deadline);
    vm = runtime.newContext();

    const boot = vm.evalCode(program, FILENAME);
    if (boot.error) {
      handles.push(boot.error);
      throw guestFailure(vm, boot.error);
    }
    handles.push(boot.value);
    let value = boot.value;

    if (vm.typeof(value) === "function") {
      const argumentHandles = args.map(argument => {
        if (typeof argument === "string") return vm.newString(argument);
        if (typeof argument === "number" && Number.isFinite(argument)) return vm.newNumber(argument);
        throw fail("invalid_input", "invalid rule arguments");
      });
      handles.push(...argumentHandles);
      const called = vm.callFunction(value, vm.undefined, ...argumentHandles);
      if (called.error) {
        handles.push(called.error);
        throw guestFailure(vm, called.error);
      }
      handles.push(called.value);
      value = called.value;
    }

    if (vm.typeof(value) !== "string") {
      throw fail("invalid_response", "rule returned invalid output");
    }
    const output = vm.getString(value);
    if (output.length > LIMITS.maxOutputBytes
        || Buffer.byteLength(output, "utf8") > LIMITS.maxOutputBytes) {
      throw fail("output_limit", "rule output limit exceeded");
    }
    return output;
  } catch (error) {
    throw hostFailure(error);
  } finally {
    handles.reverse().forEach(safeDispose);
    if (vm) safeDispose(vm);
    if (runtime) safeDispose(runtime);
  }
}

function validateSearchOutput(raw) {
  const invalid = (message = "rule returned invalid search data") => fail("invalid_response", message);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid();
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !keys.includes("items") || !keys.includes("more")
      || !Array.isArray(parsed.items) || typeof parsed.more !== "boolean"
      || parsed.items.length > LIMITS.pageSize) {
    throw invalid();
  }

  const seen = new Set();
  const items = parsed.items.map(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw invalid("rule returned invalid search item");
    }
    const itemKeys = Object.keys(item);
    if (itemKeys.length !== 2 || !itemKeys.includes("id") || !itemKeys.includes("title")) {
      throw invalid("rule returned invalid search item");
    }
    if (typeof item.id !== "string" || !/^mytv-synthetic-\d{3}$/.test(item.id) || seen.has(item.id)) {
      throw invalid("rule returned invalid search item");
    }
    if (typeof item.title !== "string" || !item.title.trim() || item.title.length > 120
        || /[\u0000-\u001f\u007f]|:\/\//.test(item.title)) {
      throw invalid("rule returned invalid search item");
    }
    seen.add(item.id);
    return { id: item.id, title: item.title };
  });
  if (parsed.more && items.length !== LIMITS.pageSize) {
    throw invalid("rule returned inconsistent pagination");
  }
  return { items, more: parsed.more };
}

const wasm = await newQuickJSWASMModuleFromVariant(variant);
let active = 0;

async function runSearch(input) {
  const parsed = validateInput(input);
  if (active >= LIMITS.maxActive) {
    throw fail("busy", "search concurrency limit reached");
  }
  active++;
  try {
    await Promise.resolve();
    return validateSearchOutput(runGuest(RULE_PROGRAM, [parsed.keyword, parsed.page]));
  } finally {
    active--;
  }
}

const stableHost = Object.freeze({ search: runSearch });

function selectHost(version) {
  if (version !== RULE_VERSION) {
    throw fail("unsupported_version", "rule version is not supported");
  }
  return stableHost;
}

export async function search(input, version = RULE_VERSION) {
  return selectHost(version).search(input);
}
