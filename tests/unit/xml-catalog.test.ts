import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/worker/lib/http";
import type { SafeFetchOptions, SafeFetchResult } from "../../src/worker/lib/safe-fetch";
import {
  XML_CATALOG_FETCH_TIMEOUT_MS,
  XML_CATALOG_MAX_BYTES,
  buildXmlCatalogUrl,
  fetchXmlCatalogue,
  isXmlCatalogUrl,
  parseMacCmsXml,
  type XmlCatalogueFetchDeps,
} from "../../src/worker/lib/xml-catalog";

const API_PATH = "https://cms.example/api.php/provide/vod/at/xml/";
const API_QUERY = "https://cms.example/api.php/provide/vod/?at=xml";
const API_FORMAT_QUERY = "https://cms.example/api.php/provide/vod/?format=xml";

function captureError(run: () => unknown): HttpError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  return caught as HttpError;
}

async function captureAsyncError(run: () => Promise<unknown>): Promise<HttpError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HttpError);
  return caught as HttpError;
}

function expectXmlError(text: string, status: number, code: string): HttpError {
  const error = captureError(() => parseMacCmsXml(text));
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
  return error;
}

function episodesPreview(raw: string): Array<Array<{ label: string; url: string }>> {
  return raw.split("$$$").map((group) => group.split("#").map((entry) => {
    const separator = entry.indexOf("$");
    return {
      label: entry.slice(0, separator),
      url: new URL(entry.slice(separator + 1)).href,
    };
  }));
}

describe("MacCMS XML URL validation", () => {
  it("recognizes explicit XML paths and at/format XML query markers only", () => {
    const accepted = [
      API_PATH,
      API_PATH.replace(/\/$/, ""),
      `${API_PATH}?ac=list&pg=2`,
      API_QUERY,
      `${API_QUERY}&format=xml&ac=detail`,
      `${API_FORMAT_QUERY}&pg=1`,
      "https://cms.example/provide/vod/at/xml/",
    ];
    for (const raw of accepted) {
      expect(isXmlCatalogUrl(new URL(raw)), raw).toBe(true);
    }

    const rejected = [
      "http://cms.example/api.php/provide/vod/at/xml/",
      "https://user:pass@cms.example/api.php/provide/vod/at/xml/",
      "https://cms.example:8443/api.php/provide/vod/at/xml/",
      "https://127.0.0.1/api.php/provide/vod/at/xml/",
      "https://localhost/api.php/provide/vod/at/xml/",
      "https://[::1]/api.php/provide/vod/at/xml/",
      "https://cms.example/api.php/provide/vod/",
      "https://cms.example/api.php/provide/vod/at/json/",
      "https://cms.example/api.php/provide/vod/?at=json",
      "https://cms.example/api.php/provide/vod/?format=json",
      "https://cms.example/api.php/provide/vod/?at=xml&at=json",
      "https://cms.example/api.php/provide/vod/?at=xml&ac=bogus",
      "https://cms.example/api.php/provide/vod/?at=xml&pg=0",
      "https://cms.example/api.php/provide/vod/?at=xml&evil=1",
      "https://cms.example/download.php/file.xml",
      "https://cms.example/provide/vod/at/xml/extra.xml",
    ];
    for (const raw of rejected) {
      expect(isXmlCatalogUrl(new URL(raw)), raw).toBe(false);
    }
  });

  it("builds encoded allowlisted URLs while preserving the explicit endpoint style", () => {
    const built = new URL(buildXmlCatalogUrl(`${API_QUERY}&pg=1#ignored`, {
      ac: "videolist",
      pg: 2,
      t: "003",
      wd: "中文 搜索",
      ids: "7, 8, 007",
      h: 24,
      by: "vod_time",
      order: "DESC",
      area: undefined,
    }));
    expect(built.pathname).toBe("/api.php/provide/vod/");
    expect(built.hash).toBe("");
    expect(built.searchParams.get("at")).toBe("xml");
    expect(built.searchParams.get("format")).toBeNull();
    expect(built.searchParams.get("ac")).toBe("videolist");
    expect(built.searchParams.get("pg")).toBe("2");
    expect(built.searchParams.get("t")).toBe("3");
    expect(built.searchParams.get("wd")).toBe("中文 搜索");
    expect(built.searchParams.get("ids")).toBe("7,8");
    expect(built.searchParams.get("h")).toBe("24");
    expect(built.searchParams.get("by")).toBe("vod_time");
    expect(built.searchParams.get("order")).toBe("desc");
    expect(built.searchParams.get("area")).toBeNull();

    const pathStyle = new URL(buildXmlCatalogUrl(`${API_PATH}?at=xml&pg=1#top`, {
      ac: "list",
      pg: undefined,
    }));
    expect(pathStyle.pathname).toBe("/api.php/provide/vod/at/xml/");
    expect(pathStyle.searchParams.get("at")).toBeNull();
    expect(pathStyle.searchParams.get("format")).toBeNull();
    expect(pathStyle.searchParams.get("ac")).toBe("list");
    expect(pathStyle.searchParams.get("pg")).toBeNull();
    expect(pathStyle.hash).toBe("");

    const formatStyle = new URL(buildXmlCatalogUrl(`${API_FORMAT_QUERY}#fragment`, {
      ac: "detail",
      ids: 9,
    }));
    expect(formatStyle.pathname).toBe("/api.php/provide/vod/");
    expect(formatStyle.searchParams.get("format")).toBe("xml");
    expect(formatStyle.searchParams.get("ac")).toBe("detail");
    expect(formatStyle.searchParams.get("ids")).toBe("9");
    expect(formatStyle.hash).toBe("");
  });

  it("rejects unsafe bases and non-allowlisted or malformed parameters", () => {
    const cases: Array<[string, Record<string, string | number | undefined>, string]> = [
      ["http://cms.example/api.php/provide/vod/at/xml/", { ac: "list" }, "invalid_xml_catalog_url"],
      ["https://user:pass@cms.example/api.php/provide/vod/at/xml/", { ac: "list" }, "invalid_xml_catalog_url"],
      ["https://cms.example/file.xml", { ac: "list" }, "invalid_xml_catalog_url"],
      ["https://cms.example/api.php/provide/vod/", { ac: "list" }, "invalid_xml_catalog_url"],
      [API_PATH, { ac: "search" }, "invalid_xml_catalog_params"],
      [API_PATH, { pg: 0 }, "invalid_xml_catalog_params"],
      [API_PATH, { pg: 1.5 }, "invalid_xml_catalog_params"],
      [API_PATH, { t: "1 OR 1=1" }, "invalid_xml_catalog_params"],
      [API_PATH, { ids: "1,abc" }, "invalid_xml_catalog_params"],
      [API_PATH, { wd: "line\nbreak" }, "invalid_xml_catalog_params"],
      [API_PATH, { evil: "1" }, "invalid_xml_catalog_params"],
      [API_PATH, { at: "json" }, "invalid_xml_catalog_params"],
    ];
    for (const [base, params, code] of cases) {
      const error = captureError(() => buildXmlCatalogUrl(base, params));
      expect(error.status, base).toBe(400);
      expect(error.code, base).toBe(code);
    }

    const privateError = captureError(() => buildXmlCatalogUrl(
      "https://127.0.0.1/api.php/provide/vod/at/xml/",
      { ac: "list" },
    ));
    expect(privateError.status).toBe(400);
    expect(privateError.code).toBe("unsafe_source_url");

    const parametersError = captureError(() => buildXmlCatalogUrl(API_PATH, null as unknown as Record<string, string>));
    expect(parametersError.code).toBe("invalid_xml_catalog_params");
  });
});

describe("strict MacCMS XML parsing", () => {
  it("parses an RSS list with categories, pagination, normalized fields and a catalogue name", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="5.1" name="站点 &amp; 测试">
        <list page="2" pagecount="9" pagesize="20" recordcount="173">
          <video>
            <id>7</id>
            <tid>2</tid>
            <name>甲 &amp; 乙 &#20013;&#x6587; &lt;b&gt;高清&lt;/b&gt;</name>
            <type>动作片</type>
            <pic> https://img.example/a.jpg </pic>
            <pic_slide>https://img.example/slide.jpg</pic_slide>
            <actor>演员一,演员二</actor>
            <director>导演</director>
            <year>2026</year>
            <area>中国大陆</area>
            <lang>国语</lang>
            <state>0</state>
            <note>更新至第 8 集</note>
            <score>8.6</score>
            <douban_score>8.2</douban_score>
            <last>2026-12-20 10:30:00</last>
            <des><![CDATA[<p>剧情 &amp; 简介</p><script>alert('x')</script>]]></des>
            <unknown><secret>不应保留</secret></unknown>
          </video>
        </list>
        <class>
          <ty id="1" pid="0">电影</ty>
          <ty tid="2" pid="1">动作片</ty>
          <ty id="003" pid="002">科幻</ty>
        </class>
      </rss>`;

    const parsed = parseMacCmsXml(xml);
    expect(parsed.format).toBe("xml");
    expect(parsed.kind).toBe("list");
    expect(parsed.name).toBe("站点 & 测试");
    expect(parsed.pagination).toEqual({ page: 2, pageCount: 9, pageSize: 20, recordCount: 173 });
    expect(parsed.categories).toEqual([
      { id: "1", name: "电影", parentId: "" },
      { id: "2", name: "动作片", parentId: "1" },
      { id: "3", name: "科幻", parentId: "2" },
    ]);
    expect(parsed.videos).toEqual([{
      vod_id: "7",
      vod_name: "甲 & 乙 中文 高清",
      type_id: "2",
      type_name: "动作片",
      vod_pic: "https://img.example/a.jpg",
      vod_pic_slide: "https://img.example/slide.jpg",
      vod_actor: "演员一,演员二",
      vod_director: "导演",
      vod_year: "2026",
      vod_area: "中国大陆",
      vod_lang: "国语",
      vod_remarks: "更新至第 8 集",
      vod_content: "剧情 & 简介",
      vod_score: "8.6",
      vod_douban_score: "8.2",
      vod_time: "2026-12-20 10:30:00",
    }]);
    expect(JSON.stringify(parsed)).not.toContain("不应保留");
    expect(Object.prototype.hasOwnProperty.call(parsed.videos[0], "unknown")).toBe(false);
    expect(parsed.warnings).toEqual([]);
  });

  it("joins multiple dd groups with $$$ and maps CDATA multi-line, multi-episode URLs", () => {
    const xml = `<rss>
      <list page="1" pagecount="1" pagesize="20" recordcount="2">
        <video>
          <id>8</id>
          <name>多线路多集</name>
          <type>连续剧</type>
          <dl>
            <dd flag="line&amp;one"><![CDATA[第1集$https://cdn.example/1.m3u8?a=1&b=2#第2集$https://cdn.example/2.m3u8]]></dd>
            <dd flag="backup"><![CDATA[第1集$https://backup.example/1.m3u8#第2集$https://backup.example/2.m3u8]]></dd>
          </dl>
        </video>
        <video>
          <id>9</id>
          <name>直接 dd 单线路</name>
          <type>电影</type>
          <dd><![CDATA[正片$https://single.example/movie.m3u8]]></dd>
        </video>
      </list>
    </rss>`;

    const parsed = parseMacCmsXml(xml);
    expect(parsed.kind).toBe("detail");
    expect(parsed.videos).toHaveLength(2);
    expect(parsed.videos[0].vod_play_from).toBe("line&one$$$backup");
    expect(parsed.videos[0].vod_play_url).toBe(
      "第1集$https://cdn.example/1.m3u8?a=1&b=2#第2集$https://cdn.example/2.m3u8"
      + "$$$"
      + "第1集$https://backup.example/1.m3u8#第2集$https://backup.example/2.m3u8",
    );
    expect(parsed.videos[1].vod_play_from).toBeUndefined();
    expect(parsed.videos[1].vod_play_url).toBe("正片$https://single.example/movie.m3u8");

    const preview = episodesPreview(parsed.videos[0].vod_play_url);
    expect(preview).toHaveLength(2);
    expect(preview[0]).toEqual([
      { label: "第1集", url: "https://cdn.example/1.m3u8?a=1&b=2" },
      { label: "第2集", url: "https://cdn.example/2.m3u8" },
    ]);
    expect(preview[1][1]).toEqual({ label: "第2集", url: "https://backup.example/2.m3u8" });
  });

  it("returns an empty video array for a category-only ac=list document", () => {
    const parsed = parseMacCmsXml(`<rss><class><ty id="10" pid="0">剧集</ty><ty id="11" pid="10">国产剧</ty></class></rss>`);
    expect(parsed.kind).toBe("categories");
    expect(parsed.name).toBeUndefined();
    expect(parsed.videos).toEqual([]);
    expect(parsed.categories).toEqual([
      { id: "10", name: "剧集", parentId: "" },
      { id: "11", name: "国产剧", parentId: "10" },
    ]);
    expect(parsed.pagination).toEqual({ page: 1, pageCount: 1, pageSize: 20, recordCount: 0 });
  });

  it("uses state as a remarks fallback and preserves a single dd without a flag", () => {
    const parsed = parseMacCmsXml(`<rss><list><video><id>1</id><name>占位</name><state>连载中</state><descr>备用简介</descr><dl><dd>正片$https://cdn.example/a.m3u8</dd></dl></video></list></rss>`);
    expect(parsed.videos[0].vod_remarks).toBe("连载中");
    expect(parsed.videos[0].vod_content).toBe("备用简介");
    expect(parsed.videos[0].vod_play_url).toBe("正片$https://cdn.example/a.m3u8");
    expect(parsed.videos[0].vod_play_from).toBeUndefined();
  });

  it("clamps pagination values to safe bounded integers", () => {
    const parsed = parseMacCmsXml(`<rss><list page="0" pagecount="999999999999999999999999" pagesize="99999999" recordcount="999999999999999999999999"/></rss>`);
    expect(parsed.pagination).toEqual({
      page: 1,
      pageCount: 100_000,
      pageSize: 5_000,
      recordCount: 1_000_000_000,
    });
    expect(Object.values(parsed.pagination).every(Number.isSafeInteger)).toBe(true);

    const fallbacks = parseMacCmsXml(`<rss><list page="-2" pagecount="bad" pagesize="abc" recordcount="-1"/></rss>`);
    expect(fallbacks.pagination).toEqual({ page: 1, pageCount: 1, pageSize: 20, recordCount: 0 });
  });
});

describe("bounded fields, counts and truncation warnings", () => {
  it("truncates long text fields and category names with warnings", () => {
    const longName = "长".repeat(205);
    const longCategory = "类".repeat(85);
    const longDescription = "字".repeat(16_900);
    const parsed = parseMacCmsXml(`<rss><list><video><id>1</id><name>${longName}</name><type>电影</type><des>${longDescription}</des></video></list><class><ty id="1">${longCategory}</ty></class></rss>`);

    expect(Array.from(parsed.videos[0].vod_name)).toHaveLength(200);
    expect(Array.from(parsed.videos[0].vod_content)).toHaveLength(16_384);
    expect(Array.from(parsed.categories[0].name)).toHaveLength(80);
    expect(parsed.warnings).toContain("部分字段超过长度上限，已截断");
  });

  it("caps videos at 500 and categories at 500", () => {
    const videos = Array.from({ length: 501 }, (_, index) => (
      `<video><id>${index + 1}</id><name>影片${index + 1}</name><type>电影</type></video>`
    )).join("");
    const categories = Array.from({ length: 501 }, (_, index) => (
      `<ty id="${index + 1}">分类${index + 1}</ty>`
    )).join("");
    const parsed = parseMacCmsXml(`<rss><list>${videos}</list><class>${categories}</class></rss>`);

    expect(parsed.videos).toHaveLength(500);
    expect(parsed.categories).toHaveLength(500);
    expect(parsed.warnings).toContain("影片数量超过 500，已截断");
    expect(parsed.warnings).toContain("分类数量超过 500，已截断");
  });

  it("caps play groups at 64 and overlong assembled play URLs", () => {
    const groups = Array.from({ length: 65 }, (_, index) => (
      `<dd flag="line${index + 1}">第${index + 1}集$https://cdn.example/${index + 1}.m3u8</dd>`
    )).join("");
    const capped = parseMacCmsXml(`<rss><list><video><id>1</id><name>多线路</name><dl>${groups}</dl></video></list></rss>`);
    expect(capped.videos[0].vod_play_url.split("$$$")).toHaveLength(64);
    expect(capped.videos[0].vod_play_from.split("$$$")).toHaveLength(64);
    expect(capped.warnings).toContain("播放线路数量超过 64，已截断");

    const hugeGroup = `<dd>正片$${"a".repeat(131_100)}</dd>`;
    const overlong = parseMacCmsXml(`<rss><list><video><id>1</id><name>超长</name><dl>${hugeGroup}</dl></video></list></rss>`);
    expect(overlong.videos[0].vod_play_url.length).toBe(131_072);
    expect(overlong.warnings).toContain("部分字段超过长度上限，已截断");
  });
});

describe("strict XML security and error handling", () => {
  it("rejects DOCTYPE, ENTITY declarations, unknown entities and processing instructions without echoing input", () => {
    const secret = "UPSTREAM_SECRET_BODY_12345";
    const doctype = expectXmlError(
      `<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><list>${secret}</list></rss>`,
      422,
      "xml_doctype_forbidden",
    );
    expect(JSON.stringify(doctype)).not.toContain(secret);

    const entityDeclaration = expectXmlError(
      `<!ENTITY xxe SYSTEM "https://evil.example/entity">${secret}`,
      422,
      "xml_entity_forbidden",
    );
    expect(JSON.stringify(entityDeclaration)).not.toContain(secret);

    const unknownEntity = expectXmlError(
      `<rss><list><video><id>1</id><name>&xxe;${secret}</name></video></list></rss>`,
      422,
      "xml_entity_rejected",
    );
    expect(JSON.stringify(unknownEntity)).not.toContain(secret);
    expect(unknownEntity.message).not.toContain("xxe");

    expectXmlError(
      `<rss><list/><?xml-stylesheet href="https://evil.example/a.xsl"?></rss>`,
      422,
      "xml_processing_instruction_forbidden",
    );
    expectXmlError(
      `<?xml version="1.0"?><?xml version="1.0"?><rss><list/></rss>`,
      422,
      "xml_processing_instruction_forbidden",
    );
    expectXmlError(
      `<rss><list><xi:include href="https://evil.example/x"/></list></rss>`,
      422,
      "xml_external_reference",
    );
    expectXmlError(
      `<rss><list><video><id>1</id><name>ok</name><__proto__><polluted>yes</polluted></__proto__></video></list></rss>`,
      422,
      "xml_unsafe_name",
    );
    expect(({} as { polluted?: string }).polluted).toBeUndefined();
  });

  it("rejects invalid numeric entities and malformed or unclosed XML", () => {
    for (const invalid of [
      `<rss><list><video><id>1</id><name>&#0;</name></video></list></rss>`,
      `<rss><list><video><id>1</id><name>&#xD800;</name></video></list></rss>`,
      `<rss><list><video><id>1</id><name>&#x110000;</name></video></list></rss>`,
      `<rss><list><video><id>1</id><name>&AMP;</name></video></list></rss>`,
    ]) {
      expectXmlError(invalid, 422, "xml_entity_rejected");
    }

    const malformed = [
      `<rss><list><video><name>broken</video></list></rss>`,
      `<rss><list>`,
      `<rss><list><video id /></list></rss>`,
      `<rss><list><video id="1" id="2"></video></list></rss>`,
      `<rss><list><!-- unclosed`,
      `<rss><list><video><des><![CDATA[unclosed</des></video></list></rss>`,
      `<rss><list/></rss><rss/>`,
      `<![CDATA[outside]]><rss><list/></rss>`,
    ];
    for (const xml of malformed) {
      const error = captureError(() => parseMacCmsXml(xml));
      expect(error.status, xml).toBe(422);
      expect(error.code, xml).toBe("xml_malformed");
    }
  });

  it("rejects unsupported XML declaration encodings and bounds comment/CDATA work", () => {
    expectXmlError(
      `<?xml version="1.0" encoding="shift_jis"?><rss><list/></rss>`,
      422,
      "unsupported_text_encoding",
    );
    expectXmlError(
      `<rss><list>${"<!--x-->".repeat(257)}<video><id>1</id></video></list></rss>`,
      422,
      "xml_limit_exceeded",
    );
    expectXmlError(
      `<rss><list><video><des><![CDATA[${"a".repeat(262_145)}]]></des></video></list></rss>`,
      422,
      "xml_limit_exceeded",
    );
    const started = Date.now();
    expectXmlError(`<rss>${"<!--".repeat(65_000)}`, 422, "xml_malformed");
    expect(Date.now() - started).toBeLessThan(750);
  });

  it("rejects HTML, JSON, empty input and non-XML text with typed errors", () => {
    const htmlError = expectXmlError(`<!DOCTYPE html><html><body>secret-html</body></html>`, 422, "xml_html_rejected");
    expect(htmlError.message).not.toContain("secret-html");
    expectXmlError(`<html><head><title>login</title></head></html>`, 422, "xml_html_rejected");

    const jsonError = expectXmlError(`{"list":[{"name":"secret-json"}]}`, 422, "xml_json_rejected");
    expect(jsonError.message).not.toContain("secret-json");
    expectXmlError(`[]`, 422, "xml_json_rejected");

    for (const empty of ["", "   \n\t ", "\uFEFF"]) {
      expectXmlError(empty, 422, "empty_xml_catalog");
    }
    expectXmlError("plain text upstream body", 422, "invalid_xml_catalog");
  });

  it("rejects excessive depth, node count and byte size", () => {
    const depthXml = `<rss><list>${"<n>".repeat(63)}${"</n>".repeat(63)}</list></rss>`;
    expectXmlError(depthXml, 422, "xml_depth_exceeded");

    const nodeXml = `<rss><list>${"<x/>".repeat(20_000)}</list></rss>`;
    expectXmlError(nodeXml, 422, "xml_node_limit_exceeded");

    const oversizedAscii = "x".repeat(XML_CATALOG_MAX_BYTES + 1);
    const asciiError = expectXmlError(oversizedAscii, 413, "xml_too_large");
    expect(asciiError.message).toContain("1 MiB");

    const oversizedUtf8 = "中".repeat(400_000);
    expect(oversizedUtf8.length).toBeLessThan(XML_CATALOG_MAX_BYTES);
    expectXmlError(oversizedUtf8, 413, "xml_too_large");
  });
});

describe("fetchXmlCatalogue dependency injection and safety", () => {
  const xml = `<rss name="注入源"><list page="1" pagecount="1" pagesize="20" recordcount="1"><video><id>1</id><name>安全抓取</name><type>电影</type></video></list></rss>`;

  it("calls the injected safeFetchText with strict HTTPS, zero redirect and bounded options", async () => {
    const fetcher = vi.fn(async (
      _url: string,
      _options: SafeFetchOptions,
    ): Promise<SafeFetchResult> => ({ text: xml, finalUrl: API_PATH }));
    const deps: XmlCatalogueFetchDeps = { safeFetchText: fetcher };

    const parsed = await fetchXmlCatalogue(API_PATH, {
      ac: "list",
      pg: 2,
      t: 3,
      wd: "中文 搜索",
      ids: undefined,
    }, deps);

    expect(parsed.name).toBe("注入源");
    expect(parsed.videos[0].vod_name).toBe("安全抓取");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [requestedUrl, options] = fetcher.mock.calls[0];
    const request = new URL(requestedUrl);
    expect(request.pathname).toBe("/api.php/provide/vod/at/xml/");
    expect(request.searchParams.get("ac")).toBe("list");
    expect(request.searchParams.get("pg")).toBe("2");
    expect(request.searchParams.get("t")).toBe("3");
    expect(request.searchParams.get("wd")).toBe("中文 搜索");
    expect(request.searchParams.get("ids")).toBeNull();
    expect(options).toEqual({
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes: XML_CATALOG_MAX_BYTES,
      timeoutMs: XML_CATALOG_FETCH_TIMEOUT_MS,
    });
  });

  it("honors bounded custom timeout/byte limits and rejects oversized injected bodies", async () => {
    const fetcher = vi.fn(async (
      _url: string,
      _options: SafeFetchOptions,
    ): Promise<SafeFetchResult> => ({ text: xml, finalUrl: API_PATH }));
    const error = await captureAsyncError(() => fetchXmlCatalogue(API_PATH, { ac: "list" }, {
      safeFetchText: fetcher,
      timeoutMs: 50,
      maxBytes: 128,
    }));
    expect(error.status).toBe(413);
    expect(error.code).toBe("xml_too_large");
    expect(fetcher.mock.calls[0][1]).toEqual({
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes: 128,
      timeoutMs: 50,
    });

    const upperFetcher = vi.fn(async (
      _url: string,
      _options: SafeFetchOptions,
    ): Promise<SafeFetchResult> => ({ text: xml, finalUrl: API_PATH }));
    await fetchXmlCatalogue(API_PATH, { ac: "list" }, {
      safeFetchText: upperFetcher,
      timeoutMs: 999_999,
      maxBytes: 99_999_999,
    });
    expect(upperFetcher.mock.calls[0][1]).toEqual({
      httpsOnly: true,
      maxRedirects: 0,
      maxBytes: XML_CATALOG_MAX_BYTES,
      timeoutMs: 12_000,
    });
  });

  it("wraps unknown fetch failures without leaking upstream error text and propagates HttpError", async () => {
    const secret = "SECRET_FETCH_BODY_987";
    const failing = vi.fn(async (): Promise<SafeFetchResult> => {
      throw new Error(secret);
    });
    const error = await captureAsyncError(() => fetchXmlCatalogue(API_PATH, { ac: "list" }, {
      safeFetchText: failing,
    }));
    expect(error.status).toBe(502);
    expect(error.code).toBe("xml_fetch_failed");
    expect(error.message).not.toContain(secret);

    const timeout = new HttpError(504, "source_fetch_timeout", "获取远程源超时，请稍后重试");
    const timeoutFetcher = vi.fn(async (): Promise<SafeFetchResult> => {
      throw timeout;
    });
    await expect(fetchXmlCatalogue(API_PATH, { ac: "list" }, {
      safeFetchText: timeoutFetcher,
    })).rejects.toBe(timeout);
  });

  it("rejects private URLs before invoking the injected fetcher", async () => {
    const fetcher = vi.fn(async (): Promise<SafeFetchResult> => ({ text: xml, finalUrl: API_PATH }));
    for (const base of [
      "https://127.0.0.1/api.php/provide/vod/at/xml/",
      "https://localhost/api.php/provide/vod/at/xml/",
      "https://[::1]/api.php/provide/vod/at/xml/",
      "http://cms.example/api.php/provide/vod/at/xml/",
      "https://user:pass@cms.example/api.php/provide/vod/at/xml/",
      "https://cms.example/file.xml",
    ]) {
      const error = await captureAsyncError(() => fetchXmlCatalogue(base, { ac: "list" }, { safeFetchText: fetcher }));
      expect(error.status, base).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects unsafe or non-catalogue final redirect URLs even from an injected fetcher", async () => {
    for (const finalUrl of [
      "https://evil.example/file.xml",
      "http://cms.example/api.php/provide/vod/at/xml/",
      "https://127.0.0.1/api.php/provide/vod/at/xml/",
    ]) {
      const fetcher = vi.fn(async (): Promise<SafeFetchResult> => ({ text: xml, finalUrl }));
      const error = await captureAsyncError(() => fetchXmlCatalogue(API_PATH, { ac: "list" }, {
        safeFetchText: fetcher,
      }));
      expect(error.status, finalUrl).toBe(502);
      expect(error.code, finalUrl).toBe("xml_redirect_rejected");
    }
  });
});
