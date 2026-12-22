import { describe, expect, it } from "vitest";
import { probeHpp, runHpp } from "../../src/hpp/runtime-core";
import { HttpError } from "../../src/worker/lib/http";
import { readHppMeta, readHppReviewMeta, readHppRuntimeMeta } from "../../src/worker/lib/hpp-meta";

describe("readHppMeta", () => {
  it("reads the real HGhub plugin header and returns only the agreed safe fields", () => {
    const source = `// ${"comment ".repeat(200)}
export const meta = {
  id: 'porna91',
  name: '91Porna',
  version: '1.0.2',
  protocol: 1,
  description: '91Porna（91porna.com）：12 个榜单分类、搜索、详情与 HLS 播放（播放接口 + CDN 鉴权头）。',
  author: 'community',
  kind: 'source',
  mature: true,
  linkDomains: ['91porna.com', 'qnlycc.cn', 'tjyyjk.cn'],
  defaultHeaders: {
    Referer: 'https://91porna.com/',
  },
};
export default function(hg) { throw new Error("never run at module init"); }`;
    expect(readHppMeta(source)).toEqual({
      id: "porna91",
      name: "91Porna",
      version: "1.0.2",
      mature: true,
    });
  });

  it("supports comments, both quote styles, nested objects, arrays, escapes and trailing commas", () => {
    const source = `/* header */
export
  const /* gap */ meta = {
    // identifiers may be quoted
    "id": "demo\\x2d01",
    name: 'Demo \\'TV\\'',
    version: \`0.7.1\`,
    mature: false,
    enabled: false,
    nested: { id: "shadow", mature: true, enabled: true, list: [1, -2.5, 3e2, true, false, null, { ok: "yes" },], },
  };`;
    expect(readHppMeta(source)).toEqual({
      id: "demo-01",
      name: "Demo 'TV'",
      version: "0.7.1",
      mature: false,
      enabled: false,
    });
  });

  it("ignores fake declarations in comments, strings, templates and regex literals", () => {
    const fake = `export const meta = { id: 'fake', name: 'Fake', version: '9' };`;
    const source = [
      `// ${fake}`,
      `/* ${fake} */`,
      `const a = "${fake}";`,
      `const b = '${fake}';`,
      "const c = `" + fake + " ${" + JSON.stringify("nested export const meta") + "}`;",
      `const d = /export const meta = \\{ id: 'fake' \\}/g;`,
      `if (ready) /export const meta = \\{ id: 'fake' \\}/.test(value);`,
      "const e = `outer ${`inner export const meta = { id: 'fake' }`}`;",
      `const ratio = total / count;`,
      `export const meta = { id: "real", name: "Real", version: "1.0.0" };`,
    ].join("\n");
    expect(readHppMeta(source)).toMatchObject({ id: "real" });
  });

  it.each([
    "",
    "   ",
    "not a script",
    "https://example.com/list.m3u8",
    "#EXTM3U\n#EXTINF:-1,Demo\nexport const meta = {id: 'not-js'};",
    "<!doctype html><script>export const meta = { id: 'html', name: 'HTML', version: '1' }</script>",
    JSON.stringify({ export: "const meta = {}", plugins: [] }),
    "const obj = { export: 1, export: 2 };",
    "const source = 'export const meta = {id: \"x\"}';",
    "console.log('ordinary script without a plugin export');",
  ])("returns null for ordinary non-plugin content %#", content => {
    expect(readHppMeta(content)).toBeNull();
  });

  it("throws a 422 HttpError for suspected plugins with missing or dynamic metadata", () => {
    const cases = [
      "export default function plugin() { return true; }",
      "export const id = 'demo';",
      "import base from './base.js';",
      "module.exports = { id: 'demo', name: 'Demo', version: '1' };",
      "exports.meta = { id: 'demo', name: 'Demo', version: '1' };",
      "definePlugin({ name: 'Demo' });",
      "export { meta };",
      "const meta = { id: 'demo', name: 'Demo', version: '1' }; export { meta };",
      "export const meta = buildMeta();",
      "export const meta: PluginMeta = { id: 'demo', name: 'Demo', version: '1' };",
      "export const meta = { ...baseMeta, id: 'demo', name: 'Demo', version: '1' };",
    ];
    for (const source of cases) {
      try {
        readHppMeta(source);
        throw new Error("expected parsing to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        expect(error).toMatchObject({ status: 422, code: "invalid_hpp_meta" });
        expect((error as HttpError).message).toMatch(/[\u4e00-\u9fff]/);
      }
    }
  });

  it.each([
    "export const meta = {",
    "export const meta = { id: 'demo', name: 'Demo', version: '1' }; trailing ???",
    "export const meta = { id: 'demo', name: 'Demo', version: '1' }",
  ])("accepts or rejects based on static object completeness %#", source => {
    if (source.endsWith("}; trailing ???")) {
      // The remainder of the module is intentionally not parsed, so this is valid.
      expect(readHppMeta(source)).toMatchObject({ id: "demo", name: "Demo", version: "1" });
    } else if (source.endsWith(" }")) {
      expect(readHppMeta(source)).toMatchObject({ id: "demo" });
    } else {
      expect(() => readHppMeta(source)).toThrow(HttpError);
    }
  });

  it("distinguishes expression continuations from a new declaration", () => {
    const meta = "export const meta = {id:'a', name:'A', version:'1'}";
    for (const tail of [" && other", "\n.value", " /* comment */ ? a : b", "\n[0]"]) {
      expect(() => readHppMeta(meta + tail)).toThrow(HttpError);
    }
    expect(readHppMeta(meta + "\nexport function search() {}")?.id).toBe("a");
  });

  it("rejects dynamic fields, unsupported values and missing/invalid required fields", () => {
    const cases = [
      "export const meta = { id: PLUGIN_ID, name: 'Demo', version: '1' };",
      "export const meta = { id: 'demo', name: `Demo ${suffix}`, version: '1' };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', list: [dynamic()] };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', callback: () => 1 };",
      "export const meta = { id: 'demo', name: 'Demo' };",
      "export const meta = { id: '', name: 'Demo', version: '1' };",
      "export const meta = { id: 'demo', name: 'Demo', version: 1 };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', mature: 'true' };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', enabled: 0 };",
    ];
    for (const source of cases) {
      expect(() => readHppMeta(source)).toThrow(HttpError);
    }
  });

  it("rejects malformed object syntax and unterminated or deeply nested literals", () => {
    const malformed = [
      "export const meta = { id: 'demo', name: 'Demo', version: '1', /* unterminated",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', nested: { a: 1, b: [2, 3] } };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', escape: '\\u12' };",
      "export const meta = { id: 'demo', name: 'Demo', version: '1', template: `a ${b}` };",
    ];
    expect(readHppMeta(malformed[1])).toMatchObject({ id: "demo" });
    for (const source of [malformed[0], malformed[2], malformed[3]]) {
      expect(() => readHppMeta(source)).toThrow(HttpError);
    }

    let nested = "0";
    for (let i = 0; i < 40; i++) nested = `[${nested}]`;
    expect(() => readHppMeta(`export const meta = { id: 'demo', name: 'Demo', version: '1', nested: ${nested} };`))
      .toThrow(/无法静态识别/);
  });

  it("uses JavaScript object semantics for duplicate top-level keys and ignores nested lookalikes", () => {
    const source = `export const meta = {
      id: 'first', name: 'First', version: '1', mature: true, enabled: true,
      details: { id: 'nested', name: 'Nested', version: '9', mature: false, enabled: false },
      id: 'last', name: 'Last', version: '2', mature: false,
    };`;
    expect(readHppMeta(source)).toEqual({ id: "last", name: "Last", version: "2", mature: false, enabled: true });
  });

  it("never turns metadata keys into object prototype mutations", () => {
    const before = Object.prototype.hasOwnProperty.call(Object.prototype, "polluted");
    const source = `export const meta = {
      id: 'demo', name: 'Demo', version: '1',
      __proto__: { polluted: true }, constructor: { prototype: { polluted: true } },
    };`;
    expect(readHppMeta(source)).toEqual({ id: "demo", name: "Demo", version: "1" });
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(before);
  });

  it("scans a near-limit leading comment in one pass before the declaration", () => {
    const source = `//${"x".repeat(900_000)}\nexport const meta = { id: "large", name: "Large", version: "1" };`;
    expect(readHppMeta(source)).toEqual({ id: "large", name: "Large", version: "1" });
  });

  it("scans a large static numeric literal without regex-per-character tokenization", () => {
    const zeroes = "0".repeat(100_000);
    const source = `export const meta = { id: "number", name: "Number", version: "1", count: ${zeroes}1 };`;
    expect(readHppMeta(source)).toEqual({ id: "number", name: "Number", version: "1" });
  });

  it("enforces the 1 MiB input bound before parsing", () => {
    expect(() => readHppMeta(" ".repeat(1024 * 1024 + 1))).toThrow(HttpError);
    try {
      readHppMeta(" ".repeat(1024 * 1024 + 1));
    } catch (error) {
      expect(error).toMatchObject({ status: 413, code: "hpp_plugin_too_large" });
    }
  });
});

describe("readHppRuntimeMeta strict module admission", () => {
  const source = (
    fields = `id: "demo.plugin-1", name: "Demo Plugin", version: "1.2.3", protocol: 1, mature: false`,
    body = 'const endpoint = "/v1/items"; return endpoint;',
    tail = "",
  ) => `export const meta = { ${fields} };\nexport default function(hg) { ${body} }${tail}`;

  it("accepts the ordinary pure module shape and ignores inert string/regex/meta lookalikes in the body", () => {
    expect(readHppRuntimeMeta(source(
      'id: "demo.plugin-1", name: "Demo Plugin", version: "1.2.3", protocol: 1, mature: false, nested: { ok: [1, -2.5, true, null] }',
      'const literal = "meta.mature = true"; const pattern = /meta\\.mature = true/; return literal + pattern.source;',
    ))).toEqual({
      id: "demo.plugin-1",
      name: "Demo Plugin",
      version: "1.2.3",
      protocol: 1,
      mature: false,
    });

    const withOrdinaryInterpolation = source(
      undefined,
      'const path = "items"; const url = `https://api.example/${path}?q=${encodeURIComponent(path)}`; return { url, meta: obj.meta };',
    );
    expect(readHppRuntimeMeta(withOrdinaryInterpolation)).toMatchObject({ id: "demo.plugin-1" });

    const semicolonless = `export const meta = {id:"demo", name:"Demo", version:"0.0.0", protocol:1, mature:false}\nexport default async function named(hg) { return hg; }`;
    expect(readHppRuntimeMeta(semicolonless)).toMatchObject({ id: "demo", version: "0.0.0", mature: false });
  });

  it("accepts ordinary static constants, regex constants, and block-body arrow factories", () => {
    const source = `const SITE = "https://anime1.me";
const API = 'https://v.anime1.me/api';
const LIST_JSON = \`https://anime1.me/animelist.json\`;
const POST_RE = /anime1\\.me\\/(\\d+)/i;
const SEASONS = ['冬', '春', '夏', '秋'];
export const meta = {
  id: 'anime1.source',
  name: 'Anime1',
  version: '1.1.0',
  protocol: 1,
  kind: 'source',
  description: '静态普通样本结构',
  mature: false,
  linkDomains: ['anime1.me', 'v.anime1.me'],
  defaultHeaders: { 'User-Agent': 'fixture', 'Accept-Language': 'zh-TW' },
  timeouts: { read: 25, playback: 30 },
};
const OPTIONS = { nested: [true, false, null, -2.5], pattern: /x+/gi };
export default async hg => {
  const inert = "meta.mature = true";
  const re = /meta|eval/;
  hg.log.warn("fixture", inert, re.source);
  return {
    search: { search() { return { items: [] }; } },
    media: {
      getDetail() { return { id: "1", title: "Demo", playlists: [{ id: "main", episodes: [] }] }; },
      resolvePlayback() { return { streams: [] }; },
    },
  };
};`;
    expect(readHppRuntimeMeta(source)).toEqual({
      id: "anime1.source",
      name: "Anime1",
      version: "1.1.0",
      protocol: 1,
      mature: false,
    });
  });

  it.each([
    ["function call initializer", 'const SITE = buildSite();'],
    ["identifier initializer", 'const SITE = baseUrl;'],
    ["binary expression initializer", 'const SITE = base + "/api";'],
    ["mutable binding", 'let SITE = "https://example.test";'],
    ["dynamic template", 'const SITE = `https://${host}/api`;'],
    ["duplicate constant", 'const SITE = "a"; const SITE = "b";'],
    ["meta alias", 'const leaked = meta;'],
    ["invalid regex flags", 'const PATTERN = /x/gg;'],
    ["unterminated regex", 'const PATTERN = /x;'],
  ])("rejects non-static or ambiguous top-level constant: %s", (_label, declaration) => {
    const moduleSource = `export const meta = {
      id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false
    };
    ${declaration}
    export default hg => { return { search: { search() { return { items: [] }; } } }; };`;
    expect(() => readHppRuntimeMeta(moduleSource)).toThrow(HttpError);
  });

  it.each([
    ["expression arrow", 'export default (hg) => ({ search: { search() { return { items: [] }; } } });'],
    ["single-parameter expression arrow", 'export default hg => ({ search: { search() { return { items: [] }; } } });'],
    ["async expression arrow", 'export default async hg => ({ search: { search() { return { items: [] }; } } });'],
  ])("accepts expression-body arrow factories without top-level evaluation: %s", (_label, factory) => {
    const moduleSource = `export const meta = {
      id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false
    };
    ${factory}`;
    expect(readHppRuntimeMeta(moduleSource)).toMatchObject({ id: "demo", mature: false });
  });

  it.each([
    ["uppercase id", 'id: "Demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false'],
    ["leading hyphen id", 'id: "-demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false'],
    ["leading underscore id", 'id: "_demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false'],
    ["path in id", 'id: "demo/x", name: "Demo", version: "1.0.0", protocol: 1, mature: false'],
    ["65 char id", `id: "${"a".repeat(65)}", name: "Demo", version: "1.0.0", protocol: 1, mature: false`],
    ["empty name", 'id: "demo", name: "", version: "1.0.0", protocol: 1, mature: false'],
    ["trimmed name", 'id: "demo", name: " Demo ", version: "1.0.0", protocol: 1, mature: false'],
    ["control name", 'id: "demo", name: "Demo\\nX", version: "1.0.0", protocol: 1, mature: false'],
    ["long name", `id: "demo", name: "${"x".repeat(161)}", version: "1.0.0", protocol: 1, mature: false`],
    ["two-part version", 'id: "demo", name: "Demo", version: "1.0", protocol: 1, mature: false'],
    ["four-part version", 'id: "demo", name: "Demo", version: "1.0.0.0", protocol: 1, mature: false'],
    ["v-prefixed version", 'id: "demo", name: "Demo", version: "v1.0.0", protocol: 1, mature: false'],
    ["leading zero version", 'id: "demo", name: "Demo", version: "01.0.0", protocol: 1, mature: false'],
    ["prerelease version", 'id: "demo", name: "Demo", version: "1.0.0-beta", protocol: 1, mature: false'],
    ["missing protocol", 'id: "demo", name: "Demo", version: "1.0.0", mature: false'],
    ["protocol zero", 'id: "demo", name: "Demo", version: "1.0.0", protocol: 0, mature: false'],
    ["protocol string", 'id: "demo", name: "Demo", version: "1.0.0", protocol: "1", mature: false'],
    ["protocol boolean", 'id: "demo", name: "Demo", version: "1.0.0", protocol: true, mature: false'],
    ["missing mature", 'id: "demo", name: "Demo", version: "1.0.0", protocol: 1'],
    ["string mature", 'id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: "false"'],
    ["numeric mature", 'id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: 0'],
  ])("rejects invalid metadata field: %s", (_label, fields) => {
    expect(() => readHppRuntimeMeta(source(fields))).toThrow(HttpError);
  });

  it.each([
    ["duplicate key", '{ id: "demo", id: "other", name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
    ["computed key", '{ ["id"]: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
    ["getter", '{ get id() { return "demo"; }, name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
    ["method", '{ id() { return "demo"; }, name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
    ["spread", '{ ...base, id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
    ["prototype key", '{ id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false, __proto__: { mature: true } }'],
    ["nonliteral meta", 'Object.freeze({ id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false })'],
    ["template interpolation", '{ id: `demo${suffix}`, name: "Demo", version: "1.0.0", protocol: 1, mature: false }'],
  ])("rejects non-literal or ambiguous metadata: %s", (_label, objectBody) => {
    expect(() => readHppRuntimeMeta(`export const meta = ${objectBody};\nexport default function(hg) {}`)).toThrow(HttpError);
  });

  it.each([
    ["mutation after meta", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; meta.mature = true; export default function(hg) {}'],
    ["statement before meta", 'globalThis.injected = true; export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default function(hg) {}'],
    ["statement after default", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default function(hg) {} console.log("top-level");'],
    ["extra export", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export const extra = 1; export default function(hg) {}'],
    ["export alias", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export { meta };'],
    ["import statement", 'import x from "./x.js"; export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default function(hg) {}'],
    ["default object", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default { run() {} };'],
    ["wrapped default arrow call", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default (hg => ({ run() {} }))();'],
    ["top-level default call", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false }; export default buildPlugin();'],
    ["missing default", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false };'],
    ["same-line missing boundary", 'export const meta = { id: "demo", name: "Demo", version: "1.0.0", protocol: 1, mature: false } export default function(hg) {}'],
  ])("rejects top-level/module contract bypass: %s", (_label, moduleSource) => {
    expect(() => readHppRuntimeMeta(moduleSource)).toThrow(HttpError);
  });

  it.each([
    ["direct mutation", 'meta.mature = true;'],
    ["aliasing meta", 'const borrowed = meta; borrowed.mature = true;'],
    ["shorthand reference", 'return { meta };'],
    ["spread reference", 'return [...meta];'],
    ["spread into Object.assign", 'Object.assign(...[meta], { mature: true });'],
    ["template spread reference", 'return `${[...meta].length}`;'],
    ["direct eval", 'eval("meta.mature = true");'],
    ["Function constructor", 'new Function("meta.mature = true")();'],
    ["unicode escaped identifier", 'm\\u0065ta.mature = true;'],
    ["template interpolation", 'return `${meta.mature}`;'],
  ])("prevents post-init meta access/forgery in plugin function: %s", (_label, body) => {
    expect(() => readHppRuntimeMeta(source(undefined, body))).toThrow(HttpError);
  });
});

describe("readHppRuntimeMeta top-level helper declarations", () => {
  const meta = `export const meta = {
    id: "demo.helpers", name: "Demo Helpers", version: "1.0.0", protocol: 1, mature: false
  };`;
  const factory = `export default function(hg) {
    return { search: { search() { return { items: [] }; } } };
  }`;

  it.each([
    ["named function", "function helper(value) { return value; }"],
    ["async named function", "async function helper(value) { return value; }"],
    ["parenthesized block arrow", "const helper = (value) => { return value; };"],
    ["single-parameter block arrow", "const helper = value => { return value; };"],
    ["async parenthesized block arrow", "const helper = async (value) => { return value; };"],
    ["async single-parameter block arrow", "const helper = async value => { return value; };"],
    ["destructured parameter helper", "function helper({ value } = {}) { return value; }"],
    ["parenthesized expression arrow", "const helper = (value) => value.trim();"],
    ["single-parameter expression arrow", "const helper = value => value.trim();"],
    ["async expression arrow", "const helper = async (value) => await fetchValue(value);"],
    ["object expression arrow", "const helper = (value) => ({ value, meta: value.meta });"],
    ["multiline expression arrow", "const helper = value => value\n  .trim()\n  .toLowerCase();"],
    ["comparison expression arrow", "const helper = (value) => value !== \"\";"],
    ["regex expression arrow", "const helper = value => /^demo/.test(value);"],
    ["template expression arrow", "const helper = value => `item:${value}`;"],
  ])("accepts static helper declaration: %s", (_label, declaration) => {
    for (const source of [
      `${declaration}\n${meta}\n${factory}`,
      `${meta}\n${declaration}\n${factory}`,
      `${meta}\n${factory}\n${declaration}`,
    ]) {
      expect(readHppRuntimeMeta(source)).toMatchObject({ id: "demo.helpers", mature: false });
    }
  });

  it("allows inert meta-shaped keys and member accesses inside helper bodies", () => {
    const source = [
      meta,
      `function inspect(value) {
        const holder = { meta: { mature: true } };
        const literal = "meta.mature = true";
        const pattern = /meta\\.mature = true/;
        return { meta: holder.meta, literal, pattern: pattern.source };
      }`,
      `const preview = (value) => { return \`value:\${value}\`; };`,
      factory,
    ].join("\n");
    expect(readHppRuntimeMeta(source)).toMatchObject({ id: "demo.helpers" });
  });

  it.each([
    ["generator declaration", "function* helper() { return 1; }"],
    ["async generator declaration", "async function* helper() { return 1; }"],
    ["anonymous declaration", "function () { return 1; }"],
    ["missing parameter list", "function helper { return 1; }"],
    ["reserved declaration name", "function if() { return 1; }"],
    ["meta declaration name", "function meta() { return 1; }"],
    ["eval declaration name", "function eval() { return 1; }"],
    ["Function declaration name", "function Function() { return 1; }"],
    ["arguments declaration name", "function arguments() { return 1; }"],
    ["function expression initializer", "const helper = function (value) { return value; };"],
    ["arrow call initializer", "const helper = (() => { return 1; })();"],
    ["expression arrow call initializer", "const helper = ((value) => value)(1);"],
    ["top-level helper invocation", "const helper = value => value; helper(\"x\");"],
    ["top-level comma in arrow expression", "const helper = value => value, other = 1;"],
    ["line break after async", "const helper = async\n(value) => { return value; };"],
    ["line break before arrow", "const helper = (value)\n=> { return value; };"],
    ["line break between async and function", "async\nfunction helper() { return 1; }"],
    ["exported helper", "export function helper() { return 1; }"],
  ])("rejects unsupported helper declaration: %s", (_label, declaration) => {
    expect(() => readHppRuntimeMeta(`${meta}\n${declaration}\n${factory}`)).toThrow(HttpError);
  });

  it.each([
    ["duplicate named helpers", "function helper() { return 1; }\nfunction helper() { return 2; }"],
    ["helper conflicts with const", 'const helper = "x";\nfunction helper() { return 1; }'],
    ["duplicate block arrows", "const helper = () => { return 1; };\nconst helper = () => { return 2; };"],
    ["arrow conflicts with function", "function helper() { return 1; }\nconst helper = () => { return 2; };"],
  ])("rejects duplicate top-level helper binding: %s", (_label, declarations) => {
    expect(() => readHppRuntimeMeta(`${meta}\n${declarations}\n${factory}`)).toThrow(HttpError);
  });

  it("rejects a named default function that conflicts with a helper binding", () => {
    const conflicting = `${meta}
function helper() { return 1; }
export default function helper(hg) { return hg; }`;
    expect(() => readHppRuntimeMeta(conflicting)).toThrow(HttpError);
  });

  const helperForms = [
    (body: string) => `function helper(value) { ${body} }`,
    (body: string) => `const helper = (value) => { ${body} };`,
  ];

  it.each([
    ["meta reference", "return meta;"],
    ["meta mutation", "meta.mature = true;"],
    ["direct eval", 'return eval("1");'],
    ["Function constructor", 'return new Function("return 1")();'],
    ["dynamic import", 'return import("x");'],
    ["export token", "return export;"],
    ["escaped meta identifier", "return m\\u0065ta;"],
    ["template meta reference", "return `${meta}`;"],
  ])("rejects forbidden expression in helper body: %s", (_label, body) => {
    for (const makeHelper of helperForms) {
      expect(() => readHppRuntimeMeta(`${meta}\n${makeHelper(body)}\n${factory}`)).toThrow(HttpError);
    }
  });

  it.each([
    ["meta reference", "const helper = value => meta;"],
    ["meta mutation", "const helper = value => (meta.mature = true);"],
    ["direct eval", "const helper = value => eval(\"1\");"],
    ["Function constructor", "const helper = value => new Function(\"return 1\")();"],
    ["dynamic import", "const helper = value => import(\"x\");"],
    ["template meta reference", "const helper = value => `${meta.mature}`;"],
  ])("rejects forbidden expression in expression-body helper: %s", (_label, declaration) => {
    expect(() => readHppRuntimeMeta(`${meta}\n${declaration}\n${factory}`)).toThrow(HttpError);
  });

  it.each([
    ["meta single parameter", "const helper = meta => { return meta; };"],
    ["meta expression single parameter", "const helper = meta => meta.trim();"],
    ["eval parenthesized parameter", "const helper = (eval) => { return eval; };"],
    ["Function default parameter", "const helper = (value = Function) => { return value; };"],
    ["meta named function parameter", "function helper(meta) { return meta; }"],
  ])("rejects forbidden helper parameter: %s", (_label, declaration) => {
    expect(() => readHppRuntimeMeta(`${meta}\n${declaration}\n${factory}`)).toThrow(HttpError);
  });

  it("loads and runs self-written static helpers through the current QuickJS runner", async () => {
    const source = `export const meta = {
  id: "demo.helpers",
  name: "Demo Helpers",
  version: "1.0.0",
  protocol: 1,
  mature: false
};
const normalize = (value) => {
  return String(value ?? "").trim().toLowerCase();
};
function formatItem(value) {
  const holder = { meta: { source: "helper" } };
  return { id: "item:" + value, title: holder.meta.source + ":" + value };
}
async function collect(params) {
  return { items: [formatItem(normalize(params.query))], next: null, total: 1 };
}
export default async function demo(hg) {
  return {
    search: {
      async search(params) {
        return collect(params);
      },
    },
  };
}`;
    expect(readHppRuntimeMeta(source)).toEqual({
      id: "demo.helpers",
      name: "Demo Helpers",
      version: "1.0.0",
      protocol: 1,
      mature: false,
    });
    const probe = await probeHpp(source);
    expect(probe.meta).toMatchObject({ id: "demo.helpers", protocol: 1, mature: false });
    await expect(runHpp(source, "search.search", { query: "  DEMO " })).resolves.toEqual({
      items: [{ id: "item:demo", title: "helper:demo" }],
      next: null,
      total: 1,
    });
  });
});

describe("expression-body arrows through QuickJS", () => {
  it("admits and runs self-written expression helpers and an expression default factory without top-level evaluation", async () => {
    const source = `export const meta = {
  id: "demo.expression",
  name: "Demo Expression",
  version: "1.0.0",
  protocol: 1,
  mature: false
};
const untouched = value => (() => { throw new Error("expression helper ran at module load"); })();
const normalize = (value) => String(value ?? "").trim().toLowerCase();
const formatItem = value => ({ id: "item:" + normalize(value), title: normalize(value) });
const makePlugin = hg => ({
  search: {
    search(params) {
      return { items: [formatItem(params.query)], next: null, total: 1 };
    },
  },
});
export default async hg => makePlugin(hg);`;
    expect(readHppRuntimeMeta(source)).toEqual({
      id: "demo.expression",
      name: "Demo Expression",
      version: "1.0.0",
      protocol: 1,
      mature: false,
    });
    expect(readHppReviewMeta(source)).toMatchObject({ id: "demo.expression", mature: false });

    const probe = await probeHpp(source);
    expect(probe.meta).toMatchObject({ id: "demo.expression", protocol: 1, mature: false });
    await expect(runHpp(source, "search.search", { query: "  Demo  " })).resolves.toEqual({
      items: [{ id: "item:demo", title: "demo" }],
      next: null,
      total: 1,
    });
  });
});

describe("readHppReviewMeta strict review admission", () => {
  const reviewSource = (
    fields = 'id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1',
    factory = "export default function(hg) { return {}; }",
  ) => `export const meta = { ${fields} };\n${factory}`;

  it("allows omitted mature and returns an absolute safe insertion offset after the meta opening brace", () => {
    const source = `// 😀 unicode prefix\nconst PREFIX = "ok";\nexport const meta = {/* leading */ id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1 };\nexport default function(hg) { return {}; }`;
    const open = source.indexOf("{", source.indexOf("export const meta"));
    const result = readHppReviewMeta(source);
    expect(result).toEqual({
      id: "demo.review",
      name: "Review Demo",
      version: "1.2.3",
      protocol: 1,
      metaInsertOffset: open + 1,
    });
    expect(result).not.toHaveProperty("mature");
    expect(source[result.metaInsertOffset - 1]).toBe("{");

    // Caller-side sample only: prove the reported offset is safe for insertion.
    const withMature = `${source.slice(0, result.metaInsertOffset)} mature: false,${source.slice(result.metaInsertOffset)}`;
    expect(readHppRuntimeMeta(withMature)).toMatchObject({ id: "demo.review", mature: false });
  });

  it.each([true, false])("returns an explicit boolean mature flag unchanged and still reports the offset", mature => {
    const source = reviewSource(`id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1, mature: ${mature}`);
    const open = source.indexOf("{");
    expect(readHppReviewMeta(source)).toEqual({
      id: "demo.review",
      name: "Review Demo",
      version: "1.2.3",
      protocol: 1,
      mature,
      metaInsertOffset: open + 1,
    });
  });

  it("keeps runtime admission strict about an explicit mature boolean", () => {
    const missingMature = reviewSource();
    expect(readHppReviewMeta(missingMature)).not.toHaveProperty("mature");
    expect(() => readHppRuntimeMeta(missingMature)).toThrow(HttpError);
    try {
      readHppRuntimeMeta(missingMature);
    } catch (error) {
      expect(error).toMatchObject({ status: 422, code: "invalid_hpp_meta" });
    }
  });

  it.each([
    ["missing id", 'name: "Review Demo", version: "1.2.3", protocol: 1'],
    ["uppercase id", 'id: "Demo", name: "Review Demo", version: "1.2.3", protocol: 1'],
    ["empty name", 'id: "demo.review", name: "", version: "1.2.3", protocol: 1'],
    ["trimmed name", 'id: "demo.review", name: " Review Demo ", version: "1.2.3", protocol: 1'],
    ["two-part version", 'id: "demo.review", name: "Review Demo", version: "1.2", protocol: 1'],
    ["missing protocol", 'id: "demo.review", name: "Review Demo", version: "1.2.3"'],
    ["protocol string", 'id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: "1"'],
    ["string mature", 'id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1, mature: "false"'],
    ["numeric mature", 'id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1, mature: 0'],
  ])("rejects invalid review metadata field: %s", (_label, fields) => {
    expect(() => readHppReviewMeta(reviewSource(fields))).toThrow(HttpError);
  });

  it.each([
    ["extra top-level statement", 'globalThis.injected = true;'],
    ["import statement", 'import x from "./x.js";'],
    ["top-level call initializer", 'const SITE = buildSite();'],
    ["IIFE helper initializer", 'const helper = (() => ({ value: 1 }))();'],
    ["comma in expression helper", 'const helper = value => value, other = 1;'],
    ["dynamic meta reference in factory", 'export default hg => meta;'],
    ["dynamic meta reference in expression helper", 'const helper = value => meta.mature;'],
    ["dynamic import in expression helper", 'const helper = value => import("x");'],
    ["extra statement after expression factory", 'export default hg => ({}) ; globalThis.injected = true;'],
    ["extra newline statement after expression factory", 'export default hg => ({})\nglobalThis.injected = true;'],
    ["ASI unary statement after expression factory", 'export default hg => ({})\n!globalThis.injected;'],
  ])("shares strict module rejection with runtime admission: %s", (_label, tail) => {
    const fields = 'id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1, mature: false';
    const source = tail.startsWith("export default")
      ? `export const meta = { ${fields} };\n${tail}`
      : `export const meta = { ${fields} };\n${tail}\nexport default hg => ({});`;
    expect(() => readHppReviewMeta(source)).toThrow(HttpError);
    expect(() => readHppRuntimeMeta(source)).toThrow(HttpError);
  });

  it("uses the same strict 256 KiB module byte bound as runtime admission", () => {
    const source = `//${"x".repeat(256 * 1024)}\nexport const meta = { id: "demo.review", name: "Review Demo", version: "1.2.3", protocol: 1 };\nexport default hg => ({});`;
    expect(() => readHppReviewMeta(source)).toThrow(HttpError);
    try {
      readHppReviewMeta(source);
    } catch (error) {
      expect(error).toMatchObject({ status: 413, code: "hpp_code_too_large" });
    }
  });

  it("rejects non-string input with the same validation error", () => {
    expect(() => readHppReviewMeta(123 as unknown as string)).toThrow(HttpError);
  });
});
