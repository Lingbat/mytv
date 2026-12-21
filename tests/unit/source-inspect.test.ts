import { describe, expect, it, vi } from "vitest";
import { inspectionUrl, inspectSource } from "../../src/worker/lib/source-inspect";
import { HttpError } from "../../src/worker/lib/http";

const base = "https://repo.example/final/index.json?session=abc";
const api = "https://cms.example/api.php/provide/vod/";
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
        { type: 4, api },
        { type: 1, api: "https://cms.example/unknown" },
        { type: 1, api: "/provide/vod/at/json/" },
      ],
      lives: [{ name: "电视", url: "./channels.m3u" }, { url: "proxy://live" }],
    }, base);
    expect(result.format).toBe("tvbox");
    expect(result.entries.map(e => e.kind)).toEqual([
      "cms", "unsupported", "unsupported", "unsupported", "unsupported", "unsupported",
      "unsupported", "cms", "live", "unsupported",
    ]);
    expect(result.entries[0]).toMatchObject({ name: "main", url: api });
    expect(result.entries[1].reason).toContain("XML");
    expect(result.entries[3].reason).toContain("Spider");
    expect(result.entries[8]).toMatchObject({ name: "电视", url: "https://repo.example/final/channels.m3u" });
    expect(result.warnings[0]).toContain("1 个重复");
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

  it("recognizes HPP metadata, never evaluating code or exposing plugin bodies", () => {
    const item = { name: "示例", id: "demo", version: "1.2.3", url: "plugins/hello.js", code: "throw new Error('NO')" };
    const result = inspect({ plugins: [item] }, base);
    expect(result.format).toBe("hpp");
    expect(result.entries[0]).toMatchObject({ kind: "hpp", name: "示例", url: "https://repo.example/final/plugins/hello.js" });
    expect(result.entries[0].reason).toContain("1.2.3");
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

  it("accepts a standalone JSON description or direct MacCMS endpoint", () => {
    expect(inspectSource("\uFEFF " + api + "?format=json").entries[0]).toMatchObject({ kind: "cms", url: api + "?format=json" });
    expect(inspect({ name: "自建", type: "cms", api: "https://cms.example/vod" })).toMatchObject({
      format: "cms", entries: [{ kind: "cms", name: "自建", url: "https://cms.example/vod" }],
    });
    expect(inspect({ name: "自建", type: "cms", api: api + "at/xml/" }).entries[0].kind).toBe("unsupported");
    expect(() => inspectSource("https://cms.example/")).toThrow(HttpError);
  });

  it.each([
    "http://cdn.example/one.json", "https://127.1/one.json", "https://[::1]/",
    "//192.168.1.1/file", "https://user:secret@repo.example/file", "javascript:void(0)",
    "https://router.lan/file", "file:///tmp/data", "https://10.0.0.8",
  ])("does not emit a blocked reference %s", url => {
    const result = inspect({ urls: [{ url }, { url: "/valid.json" }] }, base);
    expect(result.entries[0]).toMatchObject({ kind: "unsupported", url: "" });
    expect(result.entries[1].kind).toBe("subscription");
    expect(JSON.stringify(result)).not.toContain(url);
  });

  it("rejects invalid bases and disallowed direct endpoints", () => {
    expect(() => inspect({ urls: ["list.json"] }, "http://source.example/")).toThrow(HttpError);
    expect(() => inspect({ urls: ["list.json"] }, "https://localhost/")).toThrow(HttpError);
    expect(() => inspectSource("https://127.1/api.php/provide/vod/")).toThrow(HttpError);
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
