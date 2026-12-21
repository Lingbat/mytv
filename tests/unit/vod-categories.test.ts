import { beforeEach, describe, expect, it, vi } from "vitest";

interface FetchOptions {
  httpsOnly?: boolean;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
}

const mocks = vi.hoisted(() => ({
  safeFetchText: vi.fn(async (_url: string, _options?: FetchOptions) => ({ text: "", finalUrl: "" })),
}));

vi.mock("../../src/worker/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, safeFetchText: mocks.safeFetchText };
});

import { isExcludedType, readCategories } from "../../src/worker/lib/vod-categories";

const API = "https://cms.example/api.php/provide/vod/";

function reply(value: unknown) {
  return { text: JSON.stringify(value), finalUrl: API };
}

beforeEach(() => {
  mocks.safeFetchText.mockReset();
});

describe("readCategories", () => {
  it("requests the HTTPS MacCMS list endpoint with strict fetch limits and normalizes categories", async () => {
    mocks.safeFetchText.mockResolvedValue(
      reply({
        class: [
          { type_id: "1", type_name: "  <b>电影</b>&nbsp; ", type_pid: "0" },
          { type_id: 2, type_name: "动作", type_pid: "1" },
          { type_id: "003", type_name: "科幻\u0000\u200b", type_pid: 2 },
          { type_id: "4", type_name: " 国产剧 ", type_pid: "0" },
          { type_id: "", type_name: "无编号", type_pid: "0" },
        ],
      }),
    );

    const categories = await readCategories(`${API}?ac=detail&pg=2#top`);

    expect(categories).toEqual([
      { id: "1", name: "电影", parentId: "" },
      { id: "2", name: "动作", parentId: "1" },
      { id: "3", name: "科幻", parentId: "2" },
      { id: "4", name: "国产剧", parentId: "" },
    ]);
    expect(mocks.safeFetchText).toHaveBeenCalledTimes(1);
    const [url, options] = mocks.safeFetchText.mock.calls[0];
    const requested = new URL(url);
    expect(requested.origin).toBe("https://cms.example");
    expect(requested.pathname).toBe("/api.php/provide/vod/");
    expect(requested.searchParams.get("ac")).toBe("list");
    expect(requested.searchParams.get("pg")).toBe("2");
    expect(requested.hash).toBe("");
    expect(options).toEqual({
      httpsOnly: true,
      timeoutMs: 4000,
      maxRedirects: 0,
      maxBytes: 1024 * 1024,
    });
  });

  it("accepts only positive integer IDs and treats missing or invalid parents as roots", async () => {
    mocks.safeFetchText.mockResolvedValue(
      reply({
        class: [
          { type_id: 10, type_name: "电影" },
          { type_id: " 11 ", type_name: "剧集", type_pid: "not-an-id" },
          { type_id: "00012", type_name: "综艺", type_pid: "-2" },
          { type_id: "13", type_name: "动漫", type_pid: "0" },
          { type_id: 0, type_name: "零" },
          { type_id: -1, type_name: "负数" },
          { type_id: 1.5, type_name: "小数" },
          { type_id: "1.2", type_name: "字符串小数" },
          { type_id: "12x", type_name: "带字母" },
          { type_id: true, type_name: "布尔" },
          { type_id: null, type_name: "空" },
          { type_id: "9007199254740992", type_name: "超出安全整数" },
        ],
      }),
    );

    await expect(readCategories(API)).resolves.toEqual([
      { id: "10", name: "电影", parentId: "" },
      { id: "11", name: "剧集", parentId: "" },
      { id: "12", name: "综艺", parentId: "" },
      { id: "13", name: "动漫", parentId: "" },
    ]);
  });

  it("trims, cleans and deduplicates names by canonical ID while keeping more than 300 only as a 300-item result", async () => {
    const rows = [
      { type_id: "001", type_name: "  电影&nbsp;  ", type_pid: 0 },
      { type_id: 1, type_name: "重复电影", type_pid: 9 },
      { type_id: "2", type_name: "<span></span>\u0000\u200b", type_pid: 0 },
    ];
    for (let id = 3; id <= 330; id += 1) {
      rows.push({ type_id: id, type_name: `分类${id}`, type_pid: 0 });
    }
    mocks.safeFetchText.mockResolvedValue(reply({ class: rows }));

    const categories = await readCategories(API);

    expect(categories).toHaveLength(300);
    expect(categories[0]).toEqual({ id: "1", name: "电影", parentId: "9" });
    expect(categories[1]).toEqual({ id: "3", name: "分类3", parentId: "" });
    expect(categories.at(-1)).toEqual({ id: "301", name: "分类301", parentId: "" });
  });

  it.each([
    ["伦理片", true],
    ["成人动漫", true],
    ["理论", true],
    ["情色", true],
    ["色情", true],
    ["写真", true],
    ["福利", true],
    ["三级", true],
    ["里番", true],
    ["解说", true],
    ["预告", true],
    ["受限", true],
    ["限制级", true],
    ["擦边", true],
    ["两性", true],
    ["午夜剧场", true],
    ["18禁", true],
    ["R18专区", true],
    ["18+", true],
    ["AV解说", true],
    [" 成 人 ", true],
    ["ＡＶ", true],
    ["电影", false],
    ["动作片", false],
    ["国产剧", false],
    ["动漫", false],
    ["纪录片", false],
    ["AVATAR", false],
    ["导航", false],
    ["", false],
    [null, false],
  ])("classifies %j as excluded=%s", (name, expected) => {
    expect(isExcludedType(name)).toBe(expected);
  });

  it("classifies the full upstream name before truncating its display value", async () => {
    mocks.safeFetchText.mockResolvedValue(
      reply({ class: [{ type_id: 1, type_name: `${"长".repeat(85)}成人`, type_pid: 0 }] }),
    );

    await expect(readCategories(API)).resolves.toEqual([]);
  });

  it("removes restricted categories and every descendant through arbitrary depth", async () => {
    const rows: Array<Record<string, unknown>> = [
      { type_id: 1, type_name: "成人", type_pid: 0 },
      { type_id: 2, type_name: "剧情", type_pid: 1 },
      { type_id: 3, type_name: "动作", type_pid: 0 },
      { type_id: 4, type_name: "冒险", type_pid: 3 },
    ];
    let parent = 1;
    for (let id = 10; id < 90; id += 1) {
      rows.push({ type_id: id, type_name: `深层${id}`, type_pid: parent });
      parent = id;
    }
    mocks.safeFetchText.mockResolvedValue(reply({ class: rows }));

    await expect(readCategories(API)).resolves.toEqual([
      { id: "3", name: "动作", parentId: "" },
      { id: "4", name: "冒险", parentId: "3" },
    ]);
  });

  it("only includes restricted categories when the caller explicitly opts in", async () => {
    mocks.safeFetchText.mockResolvedValue(reply({
      class: [
        { type_id: 1, type_name: "电影", type_pid: 0 },
        { type_id: 2, type_name: "成人", type_pid: 0 },
        { type_id: 3, type_name: "其他", type_pid: 2 },
      ],
    }));

    await expect(readCategories(API)).resolves.toEqual([
      { id: "1", name: "电影", parentId: "" },
    ]);
    await expect(readCategories(API, true)).resolves.toEqual([
      { id: "1", name: "电影", parentId: "" },
      { id: "2", name: "成人", parentId: "" },
      { id: "3", name: "其他", parentId: "2" },
    ]);
  });

  it.each([
    ["restricted row before a benign duplicate", [
      { type_id: 1, type_name: "成人", type_pid: 0 },
      { type_id: 1, type_name: "电影", type_pid: 0 },
      { type_id: 2, type_name: "动作", type_pid: 1 },
    ]],
    ["restricted duplicate after a benign row", [
      { type_id: 1, type_name: "电影", type_pid: 0 },
      { type_id: 2, type_name: "动作", type_pid: 1 },
      { type_id: "01", type_name: "里番", type_pid: 0 },
    ]],
    ["benign-looking duplicate attached to a restricted parent", [
      { type_id: 1, type_name: "成人", type_pid: 0 },
      { type_id: 2, type_name: "动作", type_pid: 0 },
      { type_id: "002", type_name: "动作", type_pid: "001" },
    ]],
  ])("cannot bypass filtering with %s", async (_label, rows) => {
    mocks.safeFetchText.mockResolvedValue(reply({ class: rows }));

    await expect(readCategories(API)).resolves.toEqual([]);
  });

  it("terminates safely on parent cycles, whether allowed or restricted", async () => {
    mocks.safeFetchText.mockResolvedValue(
      reply({
        class: [
          { type_id: 10, type_name: "电影", type_pid: 11 },
          { type_id: 11, type_name: "剧集", type_pid: 10 },
          { type_id: 20, type_name: "成人", type_pid: 21 },
          { type_id: 21, type_name: "剧情", type_pid: 20 },
          { type_id: 30, type_name: "动作", type_pid: 31 },
          { type_id: 31, type_name: "冒险", type_pid: 32 },
          { type_id: 32, type_name: "悬疑", type_pid: 30 },
        ],
      }),
    );

    await expect(readCategories(API)).resolves.toEqual([
      { id: "10", name: "电影", parentId: "11" },
      { id: "11", name: "剧集", parentId: "10" },
      { id: "30", name: "动作", parentId: "31" },
      { id: "31", name: "冒险", parentId: "32" },
      { id: "32", name: "悬疑", parentId: "30" },
    ]);
  });

  it.each([
    {},
    { class: null },
    { class: {} },
    { class: "电影" },
    { data: [{ type_id: 1, type_name: "电影" }] },
    [],
    null,
    "not-json",
  ])("returns an empty list for an unknown response structure %j", async (payload) => {
    mocks.safeFetchText.mockResolvedValue({
      text: typeof payload === "string" ? payload : JSON.stringify(payload),
      finalUrl: API,
    });

    await expect(readCategories(API)).resolves.toEqual([]);
  });

  it.each(["<html><body>not json</body></html>", "{\"class\":", ""])("returns [] for non-JSON response %j", async text => {
    mocks.safeFetchText.mockResolvedValue({ text, finalUrl: API });

    await expect(readCategories(API)).resolves.toEqual([]);
  });

  it("accepts a UTF-8 BOM and skips malformed rows without dropping valid siblings", async () => {
    mocks.safeFetchText.mockResolvedValue({
      text: "\uFEFF" + JSON.stringify({
        class: [null, 7, "bad", {}, { type_id: 1, type_name: "电影" }],
      }),
      finalUrl: API,
    });

    await expect(readCategories(API)).resolves.toEqual([{ id: "1", name: "电影", parentId: "" }]);
  });

  it("collects explicit XML categories with the bounded collector and keeps private opt-in filtering", async () => {
    const xmlApi = API + "at/xml/";
    const xml = `<rss name="XML 分类"><class><ty id="1" pid="0">电影</ty><ty id="2" pid="1">动作</ty><ty id="3" pid="0">成人</ty><ty id="4" pid="3">其他</ty></class></rss>`;
    mocks.safeFetchText.mockResolvedValue({ text: xml, finalUrl: xmlApi });

    await expect(readCategories(xmlApi)).resolves.toEqual([
      { id: "1", name: "电影", parentId: "" },
      { id: "2", name: "动作", parentId: "1" },
    ]);
    const [url, options] = mocks.safeFetchText.mock.calls[0];
    const requested = new URL(url);
    expect(requested.pathname).toBe("/api.php/provide/vod/at/xml/");
    expect(requested.searchParams.get("ac")).toBe("list");
    expect(options).toEqual({
      httpsOnly: true,
      timeoutMs: 4000,
      maxRedirects: 0,
      maxBytes: 1024 * 1024,
    });

    mocks.safeFetchText.mockResolvedValue({ text: xml, finalUrl: xmlApi });
    await expect(readCategories(xmlApi, true)).resolves.toEqual([
      { id: "1", name: "电影", parentId: "" },
      { id: "2", name: "动作", parentId: "1" },
      { id: "3", name: "成人", parentId: "" },
      { id: "4", name: "其他", parentId: "3" },
    ]);
  });

  it("returns [] for malformed XML while keeping transport errors visible", async () => {
    const xmlApi = API + "at/xml/";
    mocks.safeFetchText.mockResolvedValue({
      text: `<rss><list><video><name>broken</video></list></rss>`,
      finalUrl: xmlApi,
    });
    await expect(readCategories(xmlApi)).resolves.toEqual([]);

    mocks.safeFetchText.mockRejectedValue(new Error("xml upstream unavailable"));
    await expect(readCategories(xmlApi)).rejects.toMatchObject({ status: 502, code: "xml_fetch_failed" });
  });

  it("returns [] for an invalid base URL without issuing a request", async () => {
    await expect(readCategories("not a url")).resolves.toEqual([]);
    expect(mocks.safeFetchText).not.toHaveBeenCalled();
  });

  it("propagates safeFetch errors so callers can report an unavailable source", async () => {
    const failure = new Error("upstream unavailable");
    mocks.safeFetchText.mockRejectedValue(failure);

    await expect(readCategories(API)).rejects.toBe(failure);
  });
});
