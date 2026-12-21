import { describe, expect, it } from "vitest";
import { parseCms } from "../../src/worker/lib/cms-format";
import { parseMacCmsXml } from "../../src/worker/lib/xml-catalog";
import { HttpError } from "../../src/worker/lib/http";

function expectCmsError(text: string, code: string, message: RegExp) {
  try {
    parseCms(text);
    throw new Error("expected parseCms to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).code).toBe(code);
    expect((error as HttpError).message).toMatch(message);
  }
}

describe("MacCMS response parser", () => {
  it("preserves JSON fields and pagecount without prototype influence", () => {
    const payload = parseCms(JSON.stringify({
      code: 1,
      pagecount: "3",
      class: [{ type_id: 1, type_name: "电影", type_pid: 0 }],
      list: [{ vod_id: 7, vod_name: "测试", nested: { keep: true }, ["__proto__"]: { polluted: true } }],
      extra: "ignored",
    }));
    expect(payload).toEqual({
      list: [{ vod_id: 7, vod_name: "测试", nested: { keep: true } }],
      pagecount: 3,
      class: [{ type_id: 1, type_name: "电影", type_pid: 0 }],
    });
    expect(Object.prototype.hasOwnProperty.call(payload.list[0], "__proto__")).toBe(false);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("maps MacCMS XML videos, play groups, entities and categories to JSON fields", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="5.1">
        <list page="1" pagecount="4" pagesize="20" recordcount="80">
          <video>
            <last>2026-12-20 10:30:00</last>
            <id>7</id>
            <tid>2</tid>
            <name>甲 &amp; 乙</name>
            <type>动作片</type>
            <pic>https://img.example/a.jpg</pic>
            <lang>国语</lang>
            <area>中国大陆</area>
            <year>2026</year>
            <state>0</state>
            <note>更新至第 8 集</note>
            <actor>演员一,演员二</actor>
            <director>导演</director>
            <dl>
              <dd flag="lzm3u8">正片$https://a.example/show.m3u8?a=1&amp;b=2</dd>
              <dd flag="backup">正片$https://b.example/show.m3u8#备用$https://b.example/backup.m3u8</dd>
            </dl>
            <des><![CDATA[<p>剧情 &amp; 简介</p>]]></des>
          </video>
        </list>
        <class>
          <ty id="1" pid="0">电影</ty>
          <ty id="2" pid="1">动作片</ty>
        </class>
      </rss>`;
    const payload = parseCms(xml);
    expect(payload.pagecount).toBe(4);
    expect(payload.list).toEqual([{
      vod_time: "2026-12-20 10:30:00",
      vod_id: "7",
      type_id: "2",
      vod_name: "甲 & 乙",
      type_name: "动作片",
      vod_pic: "https://img.example/a.jpg",
      vod_lang: "国语",
      vod_area: "中国大陆",
      vod_year: "2026",
      vod_remarks: "更新至第 8 集",
      vod_actor: "演员一,演员二",
      vod_director: "导演",
      vod_play_url: "正片$https://a.example/show.m3u8?a=1&b=2$$$正片$https://b.example/show.m3u8#备用$https://b.example/backup.m3u8",
      vod_play_from: "lzm3u8$$$backup",
      vod_content: "剧情 & 简介",
    }]);
    expect(payload.class).toEqual([
      { type_id: "1", type_name: "电影" },
      { type_id: "2", type_name: "动作片", type_pid: "1" },
    ]);
  });

  it("accepts a single XML video as an array and category-only XML", () => {
    const single = parseCms(`<rss><list pagecount="1"><video><id>9</id><name>单片</name><type>电影</type><dl><dd>正片$https://cdn.example/a.m3u8</dd></dl></video></list></rss>`);
    expect(single.list).toEqual([{
      vod_id: "9", vod_name: "单片", type_name: "电影",
      vod_play_url: "正片$https://cdn.example/a.m3u8",
    }]);
    expect(single.class).toBeUndefined();
    const categories = parseCms(`<rss><class><ty id="10">剧集</ty></class></rss>`);
    expect(categories).toEqual({
      list: [],
      class: [{ type_id: "10", type_name: "剧集" }],
    });
  });

  it("uses the playback parser's strict XML rules for DTD, ENTITY, references and unsafe names", () => {
    expectCmsError(`<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss/>`, "xml_doctype_forbidden", /DOCTYPE/);
    expectCmsError(`<rss><list/><?xml-stylesheet href="https://evil.example/a.xsl"?></rss>`, "xml_processing_instruction_forbidden", /处理指令/);
    expectCmsError(`<rss><list/><xi:include href="https://evil.example/x"/></rss>`, "xml_external_reference", /外部/);
    expectCmsError(`<rss><list><video><__proto__>x</__proto__></video></list></rss>`, "xml_unsafe_name", /不安全/);
    expectCmsError(`<rss><list><video><name>broken</video></list></rss>`, "xml_malformed", /格式|闭合/);
  });

  it("rejects unknown entities instead of silently passing them through", () => {
    expectCmsError(
      `<rss><list><video><id>1</id><name>&xxe;</name></video></list></rss>`,
      "xml_entity_rejected",
      /实体/,
    );
  });

  it("matches the playback parser for rss, list-only roots and dl/dd semantics", () => {
    const rss = `<rss><list><video><id>1</id><name>一致</name><dl><dd flag="m3u8">正片$https://cdn.example/a.m3u8</dd></dl></video></list></rss>`;
    expect(parseCms(rss).list).toEqual(parseMacCmsXml(rss).videos);
    const wrongRoot = `<list><video><id>1</id><name>根节点错误</name></video></list>`;
    for (const parse of [() => parseCms(wrongRoot), () => parseMacCmsXml(wrongRoot)]) {
      expect(parse).toThrowError(expect.objectContaining({ status: 422, code: "xml_catalog_structure" }));
    }
  });

  it("rejects hostile comment/CDATA counts and sizes in linear time", () => {
    const started = Date.now();
    expectCmsError(`<rss>${"<!--".repeat(65_000)}`, "xml_malformed", /注释未闭合/);
    expect(Date.now() - started).toBeLessThan(750);

    expectCmsError(
      `<rss><list>${"<!--x-->".repeat(257)}<video><id>1</id></video></list></rss>`,
      "xml_limit_exceeded",
      /注释/,
    );
    expectCmsError(
      `<rss><list><!--${"a".repeat(8_193)}--><video><id>1</id></video></list></rss>`,
      "xml_limit_exceeded",
      /注释/,
    );
    expectCmsError(
      `<rss><list><video><des>${"<![CDATA[x]]>".repeat(513)}</des></video></list></rss>`,
      "xml_limit_exceeded",
      /CDATA/,
    );
    expectCmsError(
      `<rss><list><video><des><![CDATA[${"a".repeat(262_145)}]]></des></video></list></rss>`,
      "xml_limit_exceeded",
      /CDATA/,
    );
  });

  it("enforces input limits and rejects empty or malformed JSON", () => {
    expectCmsError("", "invalid_cms", /为空/);
    expectCmsError("{", "invalid_cms", /JSON/);
    expectCmsError("{}", "invalid_cms", /缺少/);
    expectCmsError(JSON.stringify({ list: "raw secret" }), "invalid_cms", /list/);
    expectCmsError("x".repeat(1024 * 1024 + 1), "cms_too_large", /1 MiB/);
  });
});
