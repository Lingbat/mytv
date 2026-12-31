import { describe, expect, it, vi } from "vitest";
import { inspectionUrl, inspectSource, resolveCmsEndpoint } from "../../src/worker/lib/source-inspect";
import { HttpError } from "../../src/worker/lib/http";
import { normalizeCatalogUrl } from "../../src/worker/lib/vod-registry";

const base = "https://repo.example/final/index.json?session=abc";
const api = "https://cms.example/api.php/provide/vod/";
const type4Api = "https://type4.example/api.php/provide/vod/";
const inspect = (value: unknown, address?: string) => inspectSource(JSON.stringify(value), address);

describe("static subscription inspection", () => {
  it("classifies direct site declarations and live lists, and explains missing runtimes", () => {
    const result = inspect({
      sites: [
        { key: "main", type: 1, api },
        { name: "duplicate", type: "1", api: api + "#ignored" },
        { name: "xml", type: 0, api },
        { type: 1, api: api + "?at=xml" },
        { type: 3, api: "csp_Demo" },
        { type: 1, api: "https://cms.example/site.js" },
        { name: "type4-cms", type: 4, api: type4Api },
        { name: "type4-blocked", type: 4, api: "https://cms.example/remote" },
        { type: 1, api: "https://cms.example/unknown" },
        { type: 1, api: "/provide/vod/at/json/" },
      ],
      lives: [{ name: "电视", url: "./channels.m3u" }, { url: "proxy://live" }],
    }, base);
    expect(result.format).toBe("tvbox");
    expect(result.entries.map(e => e.kind)).toEqual([
      "cms", "unsupported", "cms", "unsupported", "unsupported", "cms",
      "unsupported", "unsupported", "cms", "live", "unsupported",
    ]);
    expect(result.entries[0]).toMatchObject({ name: "main", url: api });
    expect(result.entries[1].reason).toContain("XML");
    expect(result.entries[2]).toMatchObject({
      url: api + "at/xml/",
      reason: expect.stringContaining("XML"),
    });
    expect(result.entries[3].reason).toContain("Spider");
    expect(result.entries[5]).toMatchObject({
      name: "type4-cms", kind: "cms", url: type4Api,
      reason: expect.stringContaining("Type 4"),
      capability: { runtime: "maccms", supported: true, host: "mytv" },
    });
    expect(result.entries[6].reason).toContain("type: 4");
    expect(result.entries[6].reason).toContain("需要外部运行器");
    expect(result.entries[9]).toMatchObject({ name: "电视", url: "https://repo.example/final/channels.m3u" });
    expect(result.warnings[0]).toContain("1 个重复");
  });

  it("normalizes at/format XML markers into form-saveable endpoints and handles ports explicitly", () => {
    const xml = api + "at/xml/";
    const formatApi = "https://format.example/api.php/provide/vod/";
    const result = inspect({
      sites: [
        { name: "xml-path", type: 0, api: xml },
        { name: "xml-query", type: 0, api: api + "?ac=list&at=xml" },
        { name: "xml-format", type: 0, api: formatApi + "?ac=list&format=xml" },
        { name: "port", type: 1, api: "https://port.example:8443/api.php/provide/vod/at/xml/" },
        { name: "generic-xml", type: 0, api: "https://cms.example/vod.xml" },
        { name: "plain-type0", type: 0, api },
      ],
    });
    // The two forms for the same api host canonicalize to one URL and dedupe.
    expect(result.entries.map(e => e.kind)).toEqual(["cms", "cms", "unsupported", "unsupported", "unsupported"]);
    expect(result.entries[0]).toMatchObject({ name: "xml-path", url: xml, reason: expect.stringContaining("XML") });
    expect(result.entries[1]).toMatchObject({
      name: "xml-format",
      url: formatApi + "at/xml/",
      reason: expect.stringContaining("XML"),
    });
    expect(result.entries[2].reason).toContain("默认端口");
    expect(result.entries[3].reason).toContain("/provide/vod/at/xml/");
    expect(result.entries[4].reason).toContain("Type 0");
    expect(result.warnings[0]).toContain("1 个重复");

    const queryCases = [
      [api + "?at=xml", "xml", xml],
      [api + "?format=xml&ac=list&pg=2", "xml", xml],
      [formatApi + "?format=json&ac=list", "json", formatApi],
    ] as const;
    for (const [input, format, expectedUrl] of queryCases) {
      const endpoint = resolveCmsEndpoint(new URL(input));
      expect(endpoint).toMatchObject({
        format,
        url: expect.objectContaining({ href: expectedUrl }),
      });
      expect(normalizeCatalogUrl(endpoint!.url.href)).toBe(expectedUrl);
    }
    expect(resolveCmsEndpoint(new URL(xml + "?at=json&ac=list"))).toBeNull();
    expect(resolveCmsEndpoint(new URL("http://cms.example/api.php/provide/vod/"))).toBeNull();
    expect(resolveCmsEndpoint(new URL("https://port.example:8443/api.php/provide/vod/at/xml/"))).toBeNull();
    expect(inspectSource(api + "?format=xml&ac=list&token=secret")).toMatchObject({
      format: "cms",
      entries: [{ kind: "cms", url: xml, reason: expect.stringContaining("XML") }],
    });
    expect(JSON.stringify(inspectSource(api + "?format=xml&ac=list&token=secret"))).not.toContain("secret");
    expect(inspectSource(api + "?format=json")).toMatchObject({
      format: "cms",
      entries: [{ kind: "cms", url: api, reason: expect.stringContaining("JSON") }],
    });
  });

  it("describes Spider and script dependencies without downloading or executing them", () => {
    const result = inspect({
      sites: [
        { name: "csp", type: 3, api: "csp_Demo" },
        { name: "jar", type: 3, api: "https://deps.example/spider.jar" },
        { name: "js", type: 1, api: "https://deps.example/helper.js" },
        { name: "py", type: 1, api: "https://deps.example/helper.py" },
        { name: "wrapped", type: 3, api: "https://deps.example/package.jpg;md5;secret" },
      ],
    });
    expect(result.entries.every(entry => entry.kind === "unsupported" && entry.url === "")).toBe(true);
    expect(result.entries.every(entry => entry.reason.includes("需要外部运行器"))).toBe(true);
    expect(result.entries[0].reason).toContain("csp_");
    expect(result.entries[1].reason).toContain(".jar");
    expect(result.entries[1].reason).toContain("不能仅凭扩展名");
    expect(result.entries[2].reason).toContain(".js");
    expect(result.entries[3].reason).toContain(".py");
    expect(result.entries[4].reason).toContain(";md5;");
    expect(JSON.stringify(result)).not.toContain("deps.example");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reports a top-level TVBox spider wrapper as an external runtime dependency", () => {
    const result = inspect({
      spider: "https://deps.example/runner.jpg;md5;private-hash",
      sites: [{ name: "main", type: 1, api }],
    });
    expect(result.format).toBe("tvbox");
    expect(result.entries[0]).toMatchObject({ kind: "unsupported", name: "Spider 运行器", url: "" });
    expect(result.entries[0].reason).toContain("需要外部运行器");
    expect(result.entries[0].reason).toContain(";md5;");
    expect(result.entries[1]).toMatchObject({ kind: "cms", name: "main" });
    expect(JSON.stringify(result)).not.toContain("deps.example");
    expect(JSON.stringify(result)).not.toContain("private-hash");
    expect(inspect({ spider: "https://deps.example/runner.jpg;md5;private-hash" })).toMatchObject({
      format: "tvbox",
      entries: [{ kind: "unsupported", name: "Spider 运行器" }],
    });
    expect(() => inspect({
      spider: "https://deps.example/runner.jar",
      sites: Array.from({ length: 500 }, (_, i) => ({ type: 1, api: `${api}${i}/` })),
    })).toThrow(/500/);
  });

  it("resolves one level of both warehouse formats, without fetching nested entries", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("unexpected fetch"); });
    try {
      const result = inspect({
        name: "自选",
        urls: [{ name: "目录一", url: "sub/one.json" }, "https://repo.example/final/sub/one.json"],
        storeHouse: [{ sourceName: "目录二", sourceUrl: "../two.json" }],
      }, base);
      expect(result).toMatchObject({
        name: "自选",
        format: "multi",
        entries: [
          { kind: "subscription", name: "目录一", url: "https://repo.example/final/sub/one.json" },
          { kind: "subscription", name: "目录二", url: "https://repo.example/two.json" },
        ],
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("expands HTTP parent relative and absolute child configs without fetching", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("unexpected fetch"); });
    try {
      const result = inspect({
        name: "HTTP 多仓",
        urls: [
          { name: "相对子仓", url: "./sub/catalog" },
          { name: "HTTP 子仓", url: "http://child.example/entry" },
        ],
        storeHouse: [{ sourceName: "存储子仓", sourceUrl: "http://store.example/list" }],
      }, "http://repo.example/release/config");
      expect(result).toMatchObject({
        name: "HTTP 多仓",
        format: "multi",
        entries: [
          { kind: "subscription", name: "相对子仓", url: "http://repo.example/release/sub/catalog" },
          { kind: "subscription", name: "HTTP 子仓", url: "http://child.example/entry" },
          { kind: "subscription", name: "存储子仓", url: "http://store.example/list" },
        ],
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("supports UTF-8 BOM and JSONC comments without stripping URLs inside strings", () => {
    const nameWithCommentMarkers = "https://keep.example//path /*literal*/";
    const jsonc = [
      "\uFEFF// 顶部注释",
      "{",
      "  /* 块注释：字段仍按 JSON 解析 */",
      `  "name": ${JSON.stringify(nameWithCommentMarkers)},`,
      '  "sites": [',
      `    {"name": "站点", "type": 1, "api": "${api}"}, // 行内注释`,
      "  ],",
      '  "urls": [',
      '    {"name": "子仓", "url": "http://child.example/config"}, // 尾逗号前的注释',
      "  ],",
      "}",
    ].join("\n");
    const result = inspectSource(jsonc, "http://parent.example/release/config");
    expect(result).toMatchObject({
      name: nameWithCommentMarkers,
      format: "multi",
      entries: [
        { kind: "subscription", name: "子仓", url: "http://child.example/config" },
        { kind: "cms", name: "站点", url: api },
      ],
    });
  });

  it("keeps raw control-character repair opt-in for preset parsers only", () => {
    const broken = [
      "{",
      '  // 行注释里的孤立引号 " 不应被当作字符串起点',
      '  /* 块注释里的引号 " 也不应影响后续字符串修复 */',
      '  "name": "第一行',
      '第二行\t第三行",',
      '  "sites": [{"name": "站点", "type": 1, "api": "https://1.1.1.1/provide/vod/"}]',
      "}",
    ].join("\n");
    expect(() => inspectSource(broken, base)).toThrowError(
      expect.objectContaining({ status: 422, code: "invalid_subscription" }),
    );
    const repaired = inspectSource(broken, base, {
      repairRawStringControls: true,
    });
    expect(repaired).toMatchObject({
      format: "tvbox",
      name: "第一行第二行第三行",
      entries: [{ kind: "cms", name: "站点" }],
    });
  });

  it("reports clear failures for invalid JSON and unclosed JSONC comments", () => {
    expect(() => inspectSource('{"sites": [')).toThrow(/JSON 格式错误/);
    expect(() => inspectSource('{"sites": [] /* unclosed')).toThrow(/JSON 注释未闭合/);
  });

  it("keeps HTTP sites, lives and plugins unsupported and explains the HTTPS boundary", () => {
    const result = inspect({
      sites: [{ name: "HTTP 站点", type: 1, api: "http://cms.example/api.php/provide/vod/" }],
      lives: [{ name: "HTTP 直播", url: "http://live.example/list.m3u" }],
      plugins: [{ name: "HTTP 插件", url: "http://plugin.example/plugin.js", version: "1.0.0" }],
    }, "http://parent.example/config");
    expect(result.entries).toHaveLength(3);
    for (const entry of result.entries) {
      expect(entry).toMatchObject({ kind: "unsupported", url: "" });
      expect(entry.reason).toContain("HTTPS");
      expect(entry.reason).toContain("HTTP 仅用于读取订阅配置");
    }
  });

  it("recognizes HPP metadata, never evaluating code or exposing plugin bodies", () => {
    const item = { name: "示例", id: "demo", version: "1.2.3", url: "plugins/hello.js", code: "throw new Error('NO')" };
    const result = inspect({ plugins: [item] }, base);
    expect(result.format).toBe("hpp");
    expect(result.entries[0]).toMatchObject({ kind: "hpp", name: "示例", url: "https://repo.example/final/plugins/hello.js" });
    expect(result.entries[0].reason).toContain("1.2.3");
    expect(result.entries[0].reason).toContain("仅识别");
    expect(result.entries[0].reason).not.toContain("需要外部运行器");
    expect(JSON.stringify(result)).not.toContain(item.code);
    expect(inspect({ plugins: [item] }).entries[0]).toMatchObject({ kind: "unsupported", url: "" });
  });

  it("reads HGhub top-level plugin indexes and normalizes GitHub blob files to Raw", () => {
    const index = [
      { id: "demo", file: "./plugins/demo.js", name: "演示", version: "1.0.2", enabled: false, mature: true },
      { id: "blob", file: "https://github.com/example/hghub/blob/main/plugins/blob.js", name: "Blob", version: "2.0.0" },
      { id: "missing", file: "not-a-plugin.txt", name: "忽略" },
    ];
    const result = inspectSource(JSON.stringify(index), base);
    expect(result).toMatchObject({
      format: "hpp",
      name: "HGhub 插件索引",
      entries: [
        {
          kind: "hpp", id: "demo", name: "演示", enabled: false, mature: true,
          url: "https://repo.example/final/plugins/demo.js", reason: expect.stringContaining("1.0.2"),
        },
        {
          kind: "hpp", id: "blob", name: "Blob",
          url: "https://raw.githubusercontent.com/example/hghub/main/plugins/blob.js",
        },
        { kind: "unsupported", name: "忽略", url: "" },
      ],
    });
    expect(() => inspectSource(JSON.stringify(Array.from({ length: 501 }, (_, i) => (
      { id: `p${i}`, file: `${i}.js`, version: "1" }
    ))))).toThrow(/500/);
    expect(inspectionUrl(new URL("https://github.com/example/hghub/blob/main/plugins/porna91.js?tab=raw")).href)
      .toBe("https://raw.githubusercontent.com/example/hghub/main/plugins/porna91.js");
    expect(inspectionUrl(new URL("https://raw.githubusercontent.com/example/hghub/main/plugins/a.js")).href)
      .toBe("https://raw.githubusercontent.com/example/hghub/main/plugins/a.js");
    expect(() => inspectionUrl(new URL("https://github.com/example/hghub"))).toThrow(/GitHub/);
  });

  it("returns only declared metadata for one HGhub plugin and rejects HTML or unknown scripts", () => {
    const plugin = `export const meta = { id: 'porna91', name: '91Porna', version: '1.0.2', mature: true, enabled: false };
      export default function () { throw new Error('must never execute'); }`;
    expect(inspectSource(plugin, "https://raw.githubusercontent.com/example/hghub/main/plugins/porna91.js"))
      .toMatchObject({
        format: "hpp", singlePlugin: true, name: "91Porna", warnings: [],
        entries: [{ kind: "hpp", id: "porna91", mature: true, enabled: false, url: "https://raw.githubusercontent.com/example/hghub/main/plugins/porna91.js" }],
      });
    expect(() => inspectSource("<!DOCTYPE html><html><body>GitHub page</body></html>", base)).toThrow(/HTML/);
    expect(() => inspectSource("export const meta = buildMeta();", base)).toThrow(HttpError);
  });

  it("only offers fillable canonical MacCMS endpoints and strips non-contract queries", () => {
    expect(inspectSource("\uFEFF " + api + "?format=json").entries[0]).toMatchObject({ kind: "cms", url: api });
    const nonContract = inspect({ name: "自建", type: "cms", api: "https://cms.example/vod" });
    expect(nonContract.entries[0]).toMatchObject({ kind: "unsupported", url: "" });
    expect(nonContract.entries[0].reason).toContain("/provide/vod/");
    expect(inspect({ name: "自建", type: "cms", api: api + "at/xml/" })).toMatchObject({
      format: "cms",
      entries: [{ kind: "cms", url: api + "at/xml/", reason: expect.stringContaining("XML") }],
    });
    expect(() => inspectSource("https://cms.example/")).toThrow(HttpError);
  });

  it.each([
    "http://127.0.0.1/one.json", "https://127.1/one.json", "https://[::1]/",
    "//192.168.1.1/file", "https://user:secret@repo.example/file", "javascript:void(0)",
    "https://router.lan/file", "file:///tmp/data", "https://10.0.0.8",
  ])("does not emit a blocked reference %s", url => {
    const result = inspect({ urls: [{ url }, { url: "/valid.json" }] }, base);
    expect(result.entries[0]).toMatchObject({ kind: "unsupported", url: "" });
    expect(result.entries[1].kind).toBe("subscription");
    expect(JSON.stringify(result)).not.toContain(url);
  });

  it("rejects invalid bases and disallowed direct endpoints", () => {
    expect(inspect({ urls: ["list.json"] }, "http://source.example/").entries[0]).toMatchObject({
      kind: "subscription",
      url: "http://source.example/list.json",
    });
    expect(() => inspect({ urls: ["list.json"] }, "http://localhost/")).toThrow(HttpError);
    expect(() => inspect({ urls: ["list.json"] }, "https://localhost/")).toThrow(HttpError);
    expect(() => inspectSource("http://cms.example/api.php/provide/vod/"))
      .toThrow(/HTTP MacCMS 点播接口仍不支持/);
    expect(() => inspectSource("https://127.1/api.php/provide/vod/")).toThrow(HttpError);
    expect(() => inspectSource("https://cms.example:8443/api.php/provide/vod/at/xml/")).toThrow(HttpError);
  });

  it("previews M3U and TXT as single playlists, without emitting channel URLs", () => {
    const playlist = "#EXTM3U\n#EXTINF:-1,公开频道\nhttps://cdn.example/stream.m3u8?token=secret";
    const m3u = inspectSource(playlist, base);
    expect(m3u).toMatchObject({ format: "m3u", entries: [{ kind: "live", url: base }] });
    expect(m3u.entries[0].reason).toContain("1 个频道");
    expect(JSON.stringify(m3u)).not.toContain("secret");
    const txt = inspectSource("新闻,#genre#\n早报,http://cdn.example/stream.m3u8\n晚报,https://cdn.example/late.m3u8");
    expect(txt).toMatchObject({ format: "txt", entries: [{ kind: "live", url: "" }] });
    expect(txt.entries[0].reason).toContain("2 条线路");
    expect(() => inspectSource("频道,https://192.168.1.1/x.m3u8")).toThrow(HttpError);
  });

  it.each(["", "{", "[]", '{"sites":[]}', "{}", "not a playlist", "export default function(){}"])(
    "rejects an empty or unknown source %j", text => {
      expect(() => inspectSource(text)).toThrow(HttpError);
    },
  );

  it("enforces byte and aggregate entry limits before deduplication", () => {
    expect(() => inspectSource("中".repeat(350_000))).toThrow(/1 MiB/);
    const urls = Array(500).fill("https://repo.example/v.json");
    expect(inspect({ urls }).entries).toHaveLength(1);
    expect(() => inspect({ urls, sites: [{ type: 1, api }] })).toThrow(/500/);
  });
});

describe("直播目录边界", () => {
  it("支持方括号分组名，单独标记混合协议线路", () => {
    const r = inspectSource("[新闻],#genre#\n早报,https://cdn.example/news.m3u8,rtmp://cdn.example/news");
    expect(r.format).toBe("txt");
    expect(r.entries[0].reason).toContain("1 条线路");
    expect(r.warnings.join(" ")).toContain("非 HTTP");
  });
  it.each(["TARGETDURATION", "MEDIA-SEQUENCE", "STREAM-INF"])("rejects HLS %s as channel list", tag => {
    expect(() => inspectSource("#EXTM3U\n#EXT-X-" + tag + ":6\n#EXTINF:6,\nhttps://cdn.example/01.ts"))
      .toThrow(/单条 HLS/);
  });
});

describe("HPP files and indexes", () => {
  it("reads a single script as metadata only", () => {
    const js = "export const meta={id:'demo',version:'1',name:'Demo',mature:true}; throw Error('private body')";
    const result = inspectSource(js);
    expect(result).toMatchObject({ format: "hpp", singlePlugin: true,
      entries: [{ kind: "hpp", url: "", id: "demo", name: "Demo", mature: true }] });
    expect(JSON.stringify(result)).not.toContain("private body");
    expect(inspectSource(js, base).entries[0].url).toBe(base);
    expect(() => inspectSource("channel,https://one.example/live", "https://repo.example/not-hpp.js")).toThrow(/meta/);
  });
  it("preserves index metadata and handles mixed rows without forwarding untrusted fields", () => {
    const row = { id: "demo", file: "demo.js", version: "1", enabled: false, mature: true };
    const result = inspect([row, row, null, { ...row, file: "http://localhost/file.js" }], base);
    expect(result.entries.map(e => e.kind)).toEqual(["hpp", "unsupported", "unsupported"]);
    expect(result.entries[0]).toMatchObject({ id: "demo", enabled: false, mature: true, url: "https://repo.example/final/demo.js" });
    expect(inspect([row]).entries[0].reason).toContain("相对路径");
    expect(() => inspect(Array(501).fill(row))).toThrow(/500/);
    expect(() => inspect([{ file: "movie.mp4" }])).toThrow(/订阅结构/);
  });
});

describe("TVBox JS Spider 与 Type 4 能力判定", () => {
  it("按顶层 spider 和站点声明标注能力，并隐藏依赖地址与私有后缀", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("unexpected fetch");
    });
    try {
      const result = inspect({
        name: "自有 TVBox 能力样本",
        spider: "https://private.example/spider.js;md5;private-hash",
        sites: [
          { name: "JS 引用站", type: 3, api: "csp_SelfSample", ext: "private-ext" },
          { name: "Type 4 JS", type: 4, api: "https://private.example/site.js?token=private-token" },
          { name: "Type 4 引用", type: "4", api: "csp_RemoteSample" },
          { name: "Type 4 未知入口", type: 4, api: "https://cms.example/remote" },
        ],
      });
      expect(result.format).toBe("tvbox");
      expect(result.entries).toHaveLength(5);
      expect(result.entries[0]).toMatchObject({
        kind: "unsupported",
        name: "Spider 运行器",
        capability: { runtime: "tvbox-js", label: "TVBox JS Spider", supported: false, host: "external" },
      });
      expect(result.entries[0].capability?.blocker).toContain("HPP 1");
      expect(result.entries[0].capability?.blocker).toContain("rule");
      expect(result.entries[1].capability).toMatchObject({
        runtime: "tvbox-js", label: "TVBox JS Spider", supported: false, host: "external",
      });
      expect(result.entries[1].reason).toContain("csp_");
      expect(result.entries[1].reason).toContain("顶层 spider 指向 JavaScript");
      expect(result.entries[2].capability).toMatchObject({
        runtime: "tvbox-type4", label: "TVBox Type 4", supported: false, host: "external",
      });
      expect(result.entries[2].capability?.blocker).toContain("TVBox JS Spider");
      expect(result.entries[2].reason).toContain("type: 4");
      expect(result.entries[3].capability?.runtime).toBe("tvbox-type4");
      expect(result.entries[4].capability?.runtime).toBe("tvbox-type4");
      expect(result.entries.every(entry => entry.kind === "unsupported" && entry.url === "")).toBe(true);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("private.example");
      expect(serialized).not.toContain("private-hash");
      expect(serialized).not.toContain("private-token");
      expect(serialized).not.toContain("private-ext");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("引用顶层 JAR 时，csp_ 站点按 JAR 能力阻塞", () => {
    const result = inspect({
      spider: "https://private.example/spider.jar;md5;private-hash",
      sites: [
        { name: "JAR 引用站", type: 3, api: "csp_SelfSample" },
      ],
    });
    expect(result.entries[0].capability).toMatchObject({
      runtime: "tvbox-jar", label: "TVBox JAR Spider", supported: false, host: "external",
    });
    expect(result.entries[1].capability).toMatchObject({ runtime: "tvbox-jar" });
    expect(result.entries[1].reason).toContain("csp_");
    expect(result.entries[1].reason).toContain(".jar");
  });

  it("Type 4 仅在显式通过 HTTPS MacCMS 校验时进入候选，否则保持 Type 4 阻塞", () => {
    const xmlInput = api + "at/xml/?ac=list&token=private-token";
    const result = inspect({
      sites: [
        { name: "Type4 JSON", type: 4, api: api + "?ac=detail&token=private-token" },
        { name: "Type4 XML", type: "4", api: xmlInput },
        { name: "Type4 HTTP", type: 4, api: "http://cms.example/api.php/provide/vod/" },
        { name: "Type4 port", type: 4, api: "https://cms.example:8443/api.php/provide/vod/" },
        { name: "Type4 private", type: 4, api: "https://127.0.0.1/api.php/provide/vod/" },
        { name: "Type4 other", type: 4, api: "https://cms.example/vod/remote" },
      ],
    });
    expect(result.entries.map(entry => entry.kind)).toEqual([
      "cms", "cms", "unsupported", "unsupported", "unsupported", "unsupported",
    ]);
    expect(result.entries[0]).toMatchObject({
      url: api,
      reason: expect.stringMatching(/Type 4.*MacCMS JSON/),
      capability: { runtime: "maccms", supported: true, host: "mytv" },
    });
    expect(result.entries[1]).toMatchObject({
      url: api + "at/xml/",
      reason: expect.stringMatching(/Type 4.*MacCMS XML/),
      capability: { runtime: "maccms", supported: true, host: "mytv" },
    });
    for (const entry of result.entries.slice(2)) {
      expect(entry.kind).toBe("unsupported");
      expect(entry.url).toBe("");
      expect(entry.capability).toMatchObject({ runtime: "tvbox-type4", supported: false, host: "external" });
    }
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("private-token");
    expect(serialized).not.toContain("127.0.0.1");
  });

  it("静态识别自有 TVBox JS rule 并提取静态 CMS 候选，不求值且须手动确认", () => {
    const marker = "__MYTV_SELF_TVBOX_JS_EXECUTED__";
    const store = globalThis as unknown as Record<string, unknown>;
    delete store[marker];
    const sample = [
      "/* 自有样本，不使用外部仓库 */",
      "globalThis.rule = {",
      "  title: '自有 TVBox JS 样本',",
      "  host: 'https://cms.example',",
      "  url: '/api.php/provide/vod/?ac=detail&token=private-token',",
      "  ext: {",
      "    xmlApi: 'https://xml.example/api.php/provide/vod/at/xml/?token=private-token',",
      "    notCms: 'https://other.example/index.php/vod/show/id/1.html',",
      "    computed: `https://${'bad.example'}/api.php/provide/vod/`,",
      "  },",
      "  一级: 'body a&&Text&&href',",
      "  二级: '*',",
      "  搜索: '*',",
      "};",
      `globalThis.${marker} = true;`,
      "throw new Error('must never execute');",
    ].join("\n");
    try {
      const result = inspectSource(sample, "https://sample.invalid/spider.js");
      expect(result.format).toBe("tvbox");
      expect(result.name).toBe("TVBox JS Spider");
      expect(result.entries).toHaveLength(3);
      expect(result.entries[0]).toMatchObject({
        kind: "unsupported",
        name: "自有 TVBox JS 样本",
        url: "",
        capability: { runtime: "tvbox-js", label: "TVBox JS Spider", supported: false, host: "external" },
      });
      expect(result.entries[0].reason).toContain("rule");
      expect(result.entries[0].reason).toContain("主页面");
      expect(result.entries[1]).toMatchObject({
        kind: "cms",
        url: "https://cms.example/api.php/provide/vod/",
        capability: { runtime: "maccms", supported: true, host: "mytv" },
        manualConfirmation: true,
      });
      expect(result.entries[1].reason).toContain("手动确认");
      expect(result.entries[2]).toMatchObject({
        kind: "cms",
        url: "https://xml.example/api.php/provide/vod/at/xml/",
        manualConfirmation: true,
      });
      expect(result.entries[2].reason).toContain("MacCMS XML");
      expect(result.warnings.join(" ")).toContain("2 个 MacCMS");
      expect(result.warnings.join(" ")).toContain("手动确认");
      expect(store[marker]).toBeUndefined();
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("sample.invalid");
      expect(serialized).not.toContain("must never execute");
      expect(serialized).not.toContain("private-token");
      expect(serialized).not.toContain("other.example");
      expect(serialized).not.toContain("bad.example");
    } finally {
      delete store[marker];
    }
  });
});

it.each(["export default", "module.exports ="])("静态识别 %s 导出的 TVBox 对象", prefix => {
  const result = inspectSource(prefix + " { title: '测试', host: 'https://cms.example', searchUrl: '/api.php/provide/vod/' }");
  expect(result.format).toBe("tvbox");
  expect(result.entries[0].capability).toMatchObject({ runtime: "tvbox-js", supported: false });
  expect(result.entries[1]).toMatchObject({ kind: "cms", manualConfirmation: true });
});

it("distinguishes DRPY sites from a shared JAR without returning private rule parameters", () => {
  const result = inspect({
    spider: "https://deps.example/runner.jar",
    sites: [
      { name: "A", type: 3, api: "./drpy2.min.js?private-marker", ext: "private-rule" },
      { name: "B", type: "3", api: "https://deps.example/DRPY3.js;md5;private-marker" },
      { name: "C", type: 3, api: "csp_Sample", ext: "./drpy2.js" },
      { name: "D", type: 3, api: "./other.js?name=drpy2.js" },
    ],
  });
  expect(result.entries.slice(1).map(e => e.capability?.label)).toEqual([
    "DRPY 2 候选", "DRPY 3 候选", "TVBox JAR Spider", "TVBox JS Spider",
  ]);
  expect(result.entries.every(e => !e.capability?.supported && !e.url)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private-");
});

describe("合成 TVBox 逐站兼容矩阵", () => {
  it("区分标准接口候选、运行器依赖和未知格式，且不回显扩展参数", () => {
    const result = inspectSource(JSON.stringify({
      spider: "https://fixture.invalid/spider.jar;md5;fake",
      sites: [
        { name: "标准", type: 1, api: "https://fixture.invalid/api.php/provide/vod/" },
        { name: "类入口", type: 3, api: "csp_Synthetic", ext: "fixture-secret" },
        { name: "规则", type: 3, api: "https://fixture.invalid/drpy2.min.js", ext: "fixture-secret" },
        { name: "远程", type: 4, api: "https://fixture.invalid/remote" },
        { name: "未知", api: "https://fixture.invalid/unknown" },
      ],
    }));
    const sites = result.entries.slice(1);
    expect(sites.map(entry => entry.kind)).toEqual(["cms", "unsupported", "unsupported", "unsupported", "unsupported"]);
    expect(sites.map(entry => entry.capability?.runtime)).toEqual(["maccms", "tvbox-jar", "tvbox-js", "tvbox-type4", undefined]);
    expect(sites[0].reason).toContain("尚未验证");
    expect(sites.slice(1).every(entry => entry.url === "")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
  });
});
