import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(path), "utf8");
const app = read("public/assets/app.js");
const index = read("public/index.html");
const sw = read("public/sw.js");
const sourceStore = read("src/worker/lib/source-store.ts");
const routes = read("src/worker/routes/sources.ts");
const merge = read("public/assets/live-merge.js");

describe("直播源增量分析与跨来源去重接线", () => {
  it("直播页提供刷新目录入口并只展示来源/频道摘要，频道卡不显示技术线路统计", () => {
    expect(index).toContain('id="live-refresh-btn"');
    expect(app).toContain("sourceRefresh: byId('live-refresh-btn', root)");
    expect(app).toContain("els.sourceRefresh.addEventListener('click'");
    expect(app).toContain('const snapshot = selectedSourceId ? captureLiveState() : null;');
    expect(app).toContain('loadLiveSources(snapshot, undefined, true)');
    expect(app).toContain('playback.adoptChannel?.(active)');
    expect(app).toContain('channelKeyOf(current) === channelKeyOf(active)');
    expect(app).toContain('const cached = liveCatalogCache.getCatalog(source)');
    expect(app).toContain('{fallback: id => fallbacks.get(id)}');
    expect(app).toContain('reconcileSecondaryViews()');
    expect(app).toContain('mappingVersion');
    expect(app).toContain('function isCanonicalLine');
    expect(app).toContain('data.loadedSources');
    expect(app).toContain('data.failedSources');
    expect(app).not.toContain("' 条原始线路'");
    expect(app).not.toContain("' 条独立线路'");
    expect(app).not.toContain("class: 'channel-lines'");
    expect(app).toContain('function rebuildPicker()');
    expect(app).toContain('未加载：');
  });

  it("服务端目录只返回不透明 lineKeys，预览返回 incremental，后台可读贡献度", () => {
    expect(sourceStore).toContain("lineKeys: string[]");
    expect(sourceStore).toContain("liveLineFingerprint");
    expect(routes).toContain("analyzeLivePlaylist(env");
    expect(routes).toContain("incremental");
    expect(routes).toContain('const PREFIX = "/api/admin/sources"');
    expect(routes).toContain('rest === "/contributions"');
    expect(routes).toContain('case "contributions"');
  });

  it("播放器按 lineKey 跳过跨来源重复线路并保留原始 lineIndex", () => {
    expect(merge).toContain("lineKeys");
    expect(merge).toContain("uniqueLineCount");
    expect(app).toContain("attemptedLineKeys");
    expect(app).toContain("function lineKeyFor");
    expect(app).toContain("seen.has(key)");
    expect(app).toContain("attemptedLineKeys.add(lineKeyFor(variant, lineIndex))");
    expect(app).toContain('function rebuildPicker()');
    expect(app).toContain('if (variant === 0) {');
    expect(app).toContain('if (Number.isInteger(manualLine) && manualLine >= 0 && manualLine < lineCount)');
  });

  it("后台预览挂载增量块，来源页挂载贡献度模块并正确清理", () => {
    expect(app).toContain("renderIncrementalAnalysis(h, data.incremental)");
    expect(app).toContain("mountSourceContributions(contributionsRoot, { h, apiRequest })");
    expect(app).toContain("refreshContributions()");
    expect(app).toContain("contributionsCleanup");
    expect(sw).toContain("'/assets/live-source-insights.js'");
    expect(sw).toContain("'/assets/live-source-insights.css'");
  });
});
