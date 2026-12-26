import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { parseLrc, activeLyricIndex, alignLyricLines } = await import(
  pathToFileURL(resolve("public/assets/music-lyrics.js")).href
);

describe("parseLrc", () => {
  it("解析厘秒与毫秒时间戳并保留歌词文本", () => {
    expect(parseLrc("[00:01.50]第一行\n[01:02.005]第二行")).toEqual([
      { time: 1.5, text: "第一行" },
      { time: 62.005, text: "第二行" },
    ]);
  });

  it("清理增强 LRC 的逐字时间标签但保留标准时间戳", () => {
    expect(parseLrc("[00:00.000]<378,-378>父<810,54>亲<1242,486>写(1674,918)的")).toEqual([
      { time: 0, text: "父亲写的" },
    ]);
  });

  it("一行多个时间戳会拆成多行，乱序输入按时间升序排列", () => {
    expect(parseLrc("[00:12.00]副歌\n[00:03.25][00:10.50]重复\n[00:01.00]开头")).toEqual([
      { time: 1, text: "开头" },
      { time: 3.25, text: "重复" },
      { time: 10.5, text: "重复" },
      { time: 12, text: "副歌" },
    ]);
  });

  it("跳过 LRC 元数据标签并忽略空歌词行", () => {
    const text = [
      "[ti:测试歌曲]",
      "[ar:测试歌手]",
      "[al:测试专辑]",
      "[by:测试作者]",
      "[offset:500]",
      "[00:02.00]",
      "[00:02.00]正文",
    ].join("\n");
    expect(parseLrc(text)).toEqual([{ time: 2, text: "正文" }]);
  });

  it("纯文本无时间戳时返回可渲染的普通文本行", () => {
    expect(parseLrc("第一行\n\n第二行\n第三行")).toEqual([
      { time: null, text: "第一行" },
      { time: null, text: "第二行" },
      { time: null, text: "第三行" },
    ]);
  });

  it("空文本、空白与非字符串输入返回空数组", () => {
    expect(parseLrc("")).toEqual([]);
    expect(parseLrc("  \n\t ")).toEqual([]);
    expect(parseLrc(null)).toEqual([]);
    expect(parseLrc(undefined)).toEqual([]);
  });
});

describe("activeLyricIndex", () => {
  const lines = [
    { time: 1, text: "一" },
    { time: 3.5, text: "二" },
    { time: 7, text: "三" },
  ];

  it("早于首行或无行时返回 -1", () => {
    expect(activeLyricIndex(lines, 0.99)).toBe(-1);
    expect(activeLyricIndex(lines, -1)).toBe(-1);
    expect(activeLyricIndex([], 2)).toBe(-1);
    expect(activeLyricIndex([{ time: null, text: "纯文本" }], 2)).toBe(-1);
  });

  it("返回当前时间所在行，并在时间推进时切换", () => {
    expect(activeLyricIndex(lines, 1)).toBe(0);
    expect(activeLyricIndex(lines, 3.49)).toBe(0);
    expect(activeLyricIndex(lines, 3.5)).toBe(1);
    expect(activeLyricIndex(lines, 20)).toBe(2);
  });

  it("解析 Resolver 归一化后的毫秒时间戳并随播放时间滚动，保留多时间戳", () => {
    const parsed = parseLrc(
      "[00:00.000]第一句\n[00:02.400][00:05.100]副歌\n[00:08.750]尾句",
    );
    expect(parsed).toEqual([
      { time: 0, text: "第一句" },
      { time: 2.4, text: "副歌" },
      { time: 5.1, text: "副歌" },
      { time: 8.75, text: "尾句" },
    ]);
    expect(activeLyricIndex(parsed, 0)).toBe(0);
    expect(activeLyricIndex(parsed, 2.399)).toBe(0);
    expect(activeLyricIndex(parsed, 2.4)).toBe(1);
    expect(activeLyricIndex(parsed, 5.1)).toBe(2);
    expect(activeLyricIndex(parsed, 8.75)).toBe(3);
  });
});

describe("alignLyricLines", () => {
  it("按时间戳把翻译附加到原文行，并兼容无时间戳翻译的逐行对齐", () => {
    const original = parseLrc("[00:01.00]你好\n[00:04.00]世界");
    const timedTranslation = parseLrc("[00:01.02]Hello\n[00:04.50]World");
    expect(alignLyricLines(original, timedTranslation)).toEqual([
      { time: 1, text: "你好", translation: "Hello" },
      { time: 4, text: "世界", translation: "World" },
    ]);
    expect(alignLyricLines(original, parseLrc("Hello\nWorld"))).toEqual([
      { time: 1, text: "你好", translation: "Hello" },
      { time: 4, text: "世界", translation: "World" },
    ]);
  });
});
