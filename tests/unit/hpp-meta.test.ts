import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/worker/lib/http";
import { readHppMeta } from "../../src/worker/lib/hpp-meta";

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
export default { execute() { throw new Error("never run"); } };`;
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
