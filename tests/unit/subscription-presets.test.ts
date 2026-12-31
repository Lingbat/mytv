import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/worker/lib/http";
import { inspectSource } from "../../src/worker/lib/source-inspect";
import {
  SUBSCRIPTION_PRESETS,
  decodeImageTailConfig,
  extractImageTailPayload,
  findSubscriptionPresetByUrl,
  getSubscriptionPreset,
  isFatCatPortalHtml,
  listSubscriptionPresets,
  parseFatCatPortal,
  parseSubscriptionPresetBytes,
} from "../../src/worker/lib/subscription-presets";

const ascii = (value: string): Uint8Array => new TextEncoder().encode(value);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function base64Utf8(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function jpegWithTail(config: string, gap = "\r\n  "): Uint8Array<ArrayBuffer> {
  const image = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
  ]);
  return concat(image, ascii(gap), ascii("**"), ascii(base64Utf8(config)), ascii("\n"));
}

function gifImage(trailer = true): Uint8Array<ArrayBuffer> {
  const header = ascii("GIF89a");
  const logicalScreen = new Uint8Array([1, 0, 1, 0, 0x00, 0x00, 0x00]);
  const graphicControl = new Uint8Array([0x21, 0xf9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const imageDescriptor = new Uint8Array([
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const lzwMinCodeSize = new Uint8Array([0x02]);
  // The block data deliberately contains 0x3B and 0x2C/0x21 bytes. A naive
  // scanner looking for the trailer or next block would fail here; the GIF
  // block walker must skip this length-delimited sub-block.
  const imageData = new Uint8Array([0x04, 0x2c, 0x3b, 0x21, 0x3b, 0x00]);
  const parts: Uint8Array[] = [header, logicalScreen, graphicControl, imageDescriptor, lzwMinCodeSize, imageData];
  if (trailer) parts.push(new Uint8Array([0x3b]));
  return concat(...parts);
}

function gifWithTail(config: string, trailer = true): Uint8Array<ArrayBuffer> {
  return concat(gifImage(trailer), ascii("  "), ascii("**"), ascii(base64Utf8(config)), ascii("\r\n"));
}

function bmpWithBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(new ArrayBuffer(54));
  header[0] = 0x42;
  header[1] = 0x4d;
  const view = new DataView(header.buffer);
  view.setUint32(2, 54, true);
  view.setUint32(10, 54, true);
  return concat(header, ascii("  **"), ascii(encoded));
}

function presetConfig(name: string, extra = ""): string {
  return JSON.stringify({
    name,
    sites: [{ name: `${name}站点`, type: 1, api: "https://1.1.1.1/provide/vod/" }],
    ...(extra ? { note: extra } : {}),
  });
}

describe("subscription preset registry", () => {
  it("defines all seven fixed entries with stable groups, names and parsers", () => {
    expect(SUBSCRIPTION_PRESETS).toHaveLength(7);
    expect(listSubscriptionPresets()).toEqual([
      {
        key: "fantaiying",
        group: "饭太硬",
        name: "饭太硬",
        description: "读取饭太硬固定入口，提取图片末尾的 Base64 JSONC 配置",
      },
      {
        key: "laoliubei",
        group: "老刘备",
        name: "老刘备",
        description: "读取老刘备固定入口的 JSONC 配置",
      },
      {
        key: "xiaohezi-multi",
        group: "小盒子",
        name: "小盒子 · 多仓",
        description: "读取小盒子多仓索引（严格 JSON，跟随固定入口跳转）",
      },
      {
        key: "xiaohezi-4k",
        group: "小盒子",
        name: "小盒子 · 4K",
        description: "读取小盒子 4K 配置（JSONC，仅此入口修复字符串内裸换行）",
      },
      {
        key: "xiaohezi-single",
        group: "小盒子",
        name: "小盒子 · 单仓",
        description: "读取小盒子单仓配置（严格 JSON，跟随固定入口跳转）",
      },
      {
        key: "xiaoma",
        group: "小马",
        name: "小马",
        description: "读取小马固定入口（UTF-8 BOM 严格 JSON）",
      },
      {
        key: "feimao",
        group: "肥猫",
        name: "肥猫",
        description: "读取肥猫门户并列出主用/备用配置入口，不自动递归",
      },
    ]);
    expect(getSubscriptionPreset("xiaohezi-4k")).toMatchObject({
      url: "http://xhztv.top/4k.json",
      parser: "jsonc-loose-newlines",
    });
    expect(getSubscriptionPreset("missing")).toBeUndefined();
  });

  it("matches canonical IDN, redirect-slash and portal URLs without matching other paths or queries", () => {
    const fantasy = new URL("http://www.饭太硬.net/tv").href;
    expect(findSubscriptionPresetByUrl(fantasy)?.key).toBe("fantaiying");
    expect(findSubscriptionPresetByUrl("http://xhztv.top/dc/")?.key).toBe("xiaohezi-multi");
    expect(findSubscriptionPresetByUrl("http://xhztv.top/4k.json")?.key).toBe("xiaohezi-4k");
    expect(findSubscriptionPresetByUrl("http://xhztv.top/xhz/")?.key).toBe("xiaohezi-single");
    expect(findSubscriptionPresetByUrl(new URL("http://肥猫.net/").href)?.key).toBe("feimao");
    expect(findSubscriptionPresetByUrl("https://xhztv.top/4k.json")?.key).toBe("xiaohezi-4k");
    expect(findSubscriptionPresetByUrl(new URL("https://www.饭太硬.net/tv").href)?.key).toBe("fantaiying");
    expect(findSubscriptionPresetByUrl("https://肥猫.net/")?.key).toBe("feimao");
    expect(findSubscriptionPresetByUrl("https://xhztv.top:8443/4k.json")).toBeNull();
    expect(findSubscriptionPresetByUrl("http://xhztv.top/dc?x=1")).toBeNull();
    expect(findSubscriptionPresetByUrl("http://xhztv.top/other")).toBeNull();
    expect(findSubscriptionPresetByUrl("http://127.0.0.1/tv")).toBeNull();
  });
});

describe("image tail config extraction", () => {
  it("extracts JPEG EOI, printable gap, ** marker and Base64 JSONC", () => {
    const jsonc = `// 饭太硬合成夹具\n${presetConfig("饭太硬")}`;
    const bytes = jpegWithTail(jsonc);
    expect(new TextDecoder().decode(extractImageTailPayload(bytes))).toBe(jsonc);
    expect(decodeImageTailConfig(bytes)).toBe(jsonc);
  });

  it("walks GIF blocks to the real trailer even when image data contains fake 0x3B bytes", () => {
    const config = presetConfig("肥猫备用");
    const bytes = gifWithTail(config);
    expect(new TextDecoder().decode(extractImageTailPayload(bytes))).toBe(config);
    expect(() => extractImageTailPayload(gifImage(false))).toThrowError(
      expect.objectContaining({ status: 422, code: "preset_payload_invalid_image" }),
    );
  });

  it("supports BMP tail payloads and repairs missing Base64 padding", () => {
    const config = "{\"name\":\"bmp\"}";
    const unpadded = base64Utf8(config).replace(/=+$/, "");
    expect(new TextDecoder().decode(extractImageTailPayload(bmpWithBase64(unpadded)))).toBe(config);
  });

  it("fails clearly for invalid binary, missing **, invalid Base64 and oversized payloads", () => {
    expect(() => extractImageTailPayload(ascii("not-an-image"))).toThrowError(
      expect.objectContaining({ status: 422, code: "preset_payload_invalid_image" }),
    );
    const noMarker = concat(jpegWithTail("{}").subarray(0, 22), ascii("  no marker"));
    expect(() => extractImageTailPayload(noMarker)).toThrowError(
      expect.objectContaining({ status: 422, code: "preset_payload_missing_marker" }),
    );
    const invalidBase64 = concat(jpegWithTail("{}").subarray(0, 22), ascii("**@@@@"));
    expect(() => extractImageTailPayload(invalidBase64)).toThrowError(
      expect.objectContaining({ status: 422, code: "preset_payload_invalid_base64" }),
    );
    const oversize = jpegWithTail("{\"name\":\"oversized\"}");
    expect(() => extractImageTailPayload(oversize, { maxBytes: 4 })).toThrowError(
      expect.objectContaining({ status: 413, code: "preset_payload_too_large" }),
    );
  });
});

describe("preset document parsers", () => {
  it("parses the FatCat JPEG-like image preset with JSONC comments", () => {
    const preset = getSubscriptionPreset("fantaiying")!;
    const text = `// 饭太硬注释\n${presetConfig("饭太硬配置")}`;
    const inspection = parseSubscriptionPresetBytes(
      preset,
      jpegWithTail(text),
      "http://www.饭太硬.net/tv",
      "image/x-ms-bmp",
    );
    expect(inspection).toMatchObject({
      format: "tvbox",
      name: "饭太硬配置",
      preset: { key: "fantaiying", group: "饭太硬", name: "饭太硬", parser: "image-tail-base64-jsonc" },
      entries: [{ kind: "cms", name: "饭太硬配置站点" }],
    });
  });

  it("parses Lao Liu Bei JSONC with leading and inline comments", () => {
    const preset = getSubscriptionPreset("laoliubei")!;
    const text = [
      "// 顶部注释",
      "{",
      '  "name": "老刘备配置",',
      '  "sites": [',
      '    {"name": "站点", "type": 1, "api": "https://1.1.1.1/provide/vod/"} // 行内注释',
      "  ]",
      "}",
    ].join("\n");
    const inspection = parseSubscriptionPresetBytes(preset, ascii(text), preset.url, "application/json");
    expect(inspection).toMatchObject({
      format: "tvbox",
      name: "老刘备配置",
      preset: { key: "laoliubei", parser: "jsonc" },
    });
  });

  it("parses Xiaohezi multi-repo and single-repo strict JSON with UTF-8 BOM", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const multi = parseSubscriptionPresetBytes(
      getSubscriptionPreset("xiaohezi-multi")!,
      concat(bom, ascii(JSON.stringify({
        name: "小盒子多仓",
        urls: [{ name: "子仓", url: "http://xhztv.top/dc/" }],
      }))),
      "http://xhztv.top/dc/",
      "application/json",
    );
    expect(multi).toMatchObject({
      format: "multi",
      name: "小盒子多仓",
      entries: [{ kind: "subscription", name: "子仓", url: "http://xhztv.top/dc/" }],
      preset: { key: "xiaohezi-multi", group: "小盒子", parser: "json" },
    });

    const single = parseSubscriptionPresetBytes(
      getSubscriptionPreset("xiaohezi-single")!,
      concat(bom, ascii(presetConfig("小盒子单仓"))),
      "http://xhztv.top/xhz/",
      "application/json",
    );
    expect(single).toMatchObject({
      format: "tvbox",
      name: "小盒子单仓",
      preset: { key: "xiaohezi-single", group: "小盒子", parser: "json" },
    });
  });

  it("repairs raw LF/TAB inside JSON strings only for xiaohezi-4k", () => {
    const preset = getSubscriptionPreset("xiaohezi-4k")!;
    const text = [
      "// 4K 注释",
      "{",
      '  // 注释里的孤立引号 " 不应干扰字符串修复',
      '  /* 块注释里的引号 " 也不应干扰 */',
      '  "name": "小盒子 4K // 保留字符串中的注释符',
      '第二行",',
      '  "sites": [',
      '    {"name": "4K站点", "type": 1, "api": "https://1.1.1.1/provide/vod/", "ext": "第一行',
      '第二行\t第三行"}',
      "  ]",
      "}",
    ].join("\n");
    const inspection = parseSubscriptionPresetBytes(
      preset,
      ascii(text),
      "http://xhztv.top/4k.json",
      "application/json",
    );
    expect(inspection).toMatchObject({
      format: "tvbox",
      name: "小盒子 4K // 保留字符串中的注释符第二行",
      preset: { key: "xiaohezi-4k", group: "小盒子", parser: "jsonc-loose-newlines" },
      entries: [{ kind: "cms", name: "4K站点" }],
    });
    expect(() => inspectSource(text, "http://xhztv.top/4k.json")).toThrowError(
      expect.objectContaining({ status: 422, code: "invalid_subscription" }),
    );
  });

  it("parses Xiaoma UTF-8 BOM strict JSON", () => {
    const preset = getSubscriptionPreset("xiaoma")!;
    const bytes = concat(new Uint8Array([0xef, 0xbb, 0xbf]), ascii(presetConfig("小马配置")));
    expect(parseSubscriptionPresetBytes(preset, bytes, preset.url, "application/json")).toMatchObject({
      format: "tvbox",
      name: "小马配置",
      preset: { key: "xiaoma", group: "小马", parser: "json" },
    });
  });
});

describe("FatCat portal parser", () => {
  const portal = `
    <html><body>
      <script>
        document.write('<button class="card-copy"><h3>肥猫脚本</h3><div data-copy="https://evil.example/x"></div></button>');
      </script>
      <button data-copy="https://cfg.example/main.json?a=1&amp;b=2" class="btn card-copy">
        <span><h3>肥猫&nbsp;主用</h3></span>
      </button>
      <button class='card-copy' data-copy='./backup.gif'>
        <h3>肥猫备用</h3>
      </button>
      <button class="btn card-copy" data-copy="http://127.0.0.1/ignored">
        <h3>小盒子</h3>
      </button>
    </body></html>
  `;

  it("selects only FatCat buttons, decodes entities/relative URLs and never recurses", () => {
    expect(isFatCatPortalHtml(portal)).toBe(true);
    expect(isFatCatPortalHtml('<button class="card-copy"><h3>小盒子</h3></button>')).toBe(false);
    const inspection = parseFatCatPortal(portal, "https://portal.example/");
    expect(inspection).toMatchObject({
      format: "multi",
      name: "肥猫",
      preset: { key: "feimao", group: "肥猫", parser: "html-portal" },
      warnings: [expect.stringContaining("未自动递归")],
      entries: [
        {
          kind: "subscription",
          name: "肥猫 主用",
          url: "https://cfg.example/main.json?a=1&b=2",
          capability: { runtime: "subscription", supported: true, host: "mytv" },
        },
        {
          kind: "subscription",
          name: "肥猫备用",
          url: "https://portal.example/backup.gif",
        },
      ],
    });
  });

  it("fails with 422 for an empty portal and rejects private or non-HTTP entry URLs", () => {
    expect(() => parseFatCatPortal("<html><button class='card-copy'><h3>其他品牌</h3></button></html>", "https://portal.example/"))
      .toThrowError(expect.objectContaining({ status: 422, code: "preset_portal_empty" }));
    const privatePortal = `<button class="card-copy" data-copy="http://127.0.0.1/config"><h3>肥猫主用</h3></button>`;
    expect(() => parseFatCatPortal(privatePortal, "https://portal.example/"))
      .toThrowError(expect.objectContaining({ status: 400, code: "unsafe_source_url" }));
    const scriptUrl = `<button class="card-copy" data-copy="javascript:alert(1)"><h3>肥猫主用</h3></button>`;
    expect(() => parseFatCatPortal(scriptUrl, "https://portal.example/"))
      .toThrowError(expect.objectContaining({ status: 400, code: "unsafe_source_url" }));
  });

  it("exposes clear errors through HttpError for malformed preset payloads", () => {
    const preset = getSubscriptionPreset("fantaiying")!;
    expect(() => parseSubscriptionPresetBytes(preset, ascii("broken"), preset.url)).toThrowError(HttpError);
  });
});
