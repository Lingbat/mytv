import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(path), "utf8");
const app = read("public/assets/app.js");
const index = read("public/index.html");
const sw = read("public/sw.js");
const workerIndex = read("src/worker/index.ts");
const swShell = read("public/sw.js");
const playback = read("src/worker/routes/playback.ts");
const proxy = read("src/worker/routes/proxy.ts");
const pkg = JSON.parse(read("package.json")) as { version: string };

describe("0.14 电台统一音频接线", () => {
  it("导航保持 直播｜点播｜电台｜音乐｜遥控，0.15 在电台与遥控之间开放音乐入口", () => {
    const nav = index.slice(index.indexOf('<nav class="primary-nav"'), index.indexOf("</nav>", index.indexOf('<nav class="primary-nav"')));
    const live = nav.indexOf("直播");
    const vod = nav.indexOf("点播");
    const radio = nav.indexOf("电台");
    const music = nav.indexOf("音乐");
    const remote = nav.indexOf("遥控");
    expect(live).toBeGreaterThanOrEqual(0);
    expect(live).toBeLessThan(vod);
    expect(vod).toBeLessThan(radio);
    expect(radio).toBeLessThan(music);
    expect(music).toBeLessThan(remote);
    expect(nav).toContain('id="nav-music" href="/music" data-link');
    expect(index).toContain('id="nav-radio" href="/radio"');
    expect(index).toContain('href="/assets/audio-dock.css"');
    expect(index).toContain('href="/assets/radio.css"');
    expect(index).toContain('href="/assets/music.css"');
  });

  it("全局音频条位于页面根节点之外，跨路由清理不会销毁音频会话", () => {
    expect(index).toContain('<div id="audio-dock-root"></div>');
    expect(index.indexOf('id="audio-dock-root"')).toBeGreaterThan(index.indexOf('id="app"'));
    expect(app).toContain("import {createAudioSession} from './audio-session.js';");
    expect(app).toContain("import {mountAudioDock} from './audio-dock.js';");
    expect(app).toContain("import {mountRadio} from './radio.js';");
    expect(app).toContain("mountRadio(main, h, apiRequest, session");
    expect(app).toContain("mountAudioDock(root, h, ensureAudioSession()");
    expect(app).toContain("function disposeAudio()");
    expect(app).toContain("disposeAudio();");
    const viewCleanup = app.slice(app.indexOf("function cleanupView()"), app.indexOf("/* ------------------------------- 全局 Toast"));
    expect(viewCleanup).not.toContain("audioSession");
    expect(viewCleanup).not.toContain("disposeAudio");
  });

  it("视频申请新租约前先暂停并释放音频冲突", () => {
    const beforeFetch = app.slice(app.indexOf("// Any non-audio /api/play request"), app.indexOf("let response;", app.indexOf("// Any non-audio /api/play request")));
    expect(beforeFetch).toContain("method === 'POST'");
    expect(beforeFetch).toContain("path === '/api/play'");
    expect(beforeFetch).toContain("!options.body.audioType");
    expect(beforeFetch).toContain("audioSession.suspendForVideo");
    expect(app).toContain("onPlaybackStarted: kind => reportPlaybackStart(kind)");
    expect(app).toContain("audioType: item.type");
  });

  it("Worker 注册独立电台路由并复用统一播放租约", () => {
    expect(workerIndex).toContain('import { radioRoutes } from "./routes/radio";');
    expect(workerIndex).toContain("radioRoutes,");
    expect(playback).toContain('async function handlePlay');
    expect(playback).toContain('audioType !== "radio"');
    expect(playback).toContain("resolveRadioPlayback(env, itemId, streamId)");
    expect(playback).toContain("claimPlaybackLease(env");
    expect(playback).toContain("createPlaybackToken(env");
    expect(playback).toContain('["live", "vod", "hpp", "hghub", "radio"]');
    expect(proxy).toContain("assertRadioPlaybackActive(env, payload.sv, payload.ci, payload.li)");
  });

  it("PWA 预缓存新模块但继续排除 API 与媒体代理", () => {
    for (const asset of [
      "/assets/audio-session.js",
      "/assets/audio-dock.js",
      "/assets/audio-dock.css",
      "/assets/radio.js",
      "/assets/radio.css",
    ]) {
      expect(sw).toContain(`'${asset}'`);
    }
    expect(sw).toContain(`const PWA_VERSION = '${pkg.version}'`);
    expect(sw).toContain("pathname.startsWith('/api/')");
    expect(sw).toContain("pathname === '/p' || pathname.startsWith('/p/')");
  });
});


describe("0.14.1 电台来源管理接线", () => {
  it("后台增加独立电台来源标签并挂载管理视图", () => {
    expect(index).toContain('id="admin-nav-radio"');
    expect(index).toContain('data-admin-tab="radio"');
    expect(index).toContain('href="/assets/radio-admin.css"');
    expect(app).toContain("import {mountRadioAdmin} from './radio-admin.js';");
    expect(app).toContain("else if (tab === 'radio') tabCleanup = mountRadioAdmin(panel,{h,apiRequest});");
    expect(app).toContain("'sources', 'radio', 'health'");
    expect(workerIndex).toContain('import { radioAdminRoutes } from "./routes/radio-admin";');
    expect(workerIndex).toContain("radioAdminRoutes,");
    expect(swShell).toContain("'/assets/radio-admin.js'");
    expect(swShell).toContain("'/assets/radio-admin.css'");
  });
});

describe("0.14.3 账号收藏、最近收听与统一队列接线", () => {
  it("全局创建音频库并随账号生命周期销毁，电台页注入同一实例", () => {
    expect(app).toContain("import {createAudioLibrary} from './audio-library.js';");
    expect(app).toContain("function ensureAudioLibrary()");
    expect(app).toContain("createAudioLibrary({ sync: accountSync, session })");
    expect(app).toContain("audioLibrary.restoreQueue?.()");
    expect(app).toContain("library: ensureAudioLibrary()");
    expect(app).toContain("function disposeAudioLibrary()");
    expect(app).toContain("disposeAudioLibrary();");
    expect(swShell).toContain("'/assets/audio-library.js'");
  });

  it("电台页使用统一队列、收藏与最近收听，全局音频条提供上一台/下一台", () => {
    const radio = read("public/assets/radio.js");
    const dock = read("public/assets/audio-dock.js");
    expect(radio).toContain("options.library");
    expect(radio).toContain("session.setQueue(items, target, { autoplay: true })");
    expect(radio).toContain("toggleFavorite(entry)");
    expect(radio).toContain("renderRecentSection()");
    expect(radio).toContain("favoriteEntries");
    expect(radio).toContain("recentEntries");
    expect(dock).toContain("'data-audio-action': 'previous'");
    expect(dock).toContain("'data-audio-action': 'next'");
    expect(dock).toContain("invokeSession(session, 'previous')");
    expect(dock).toContain("invokeSession(session, 'next')");
  });
});


describe("0.14.3.2 电台来源编辑、删除与电台 A/B 同步", () => {
  it("管理页提供编辑、内容更新和删除，并保护内置来源", () => {
    const admin = read("public/assets/radio-admin.js");
    const store = read("src/worker/lib/radio-admin-store.ts");
    const routes = read("src/worker/routes/radio-admin.ts");
    expect(admin).toContain("'data-radio-admin-action': 'edit'");
    expect(admin).toContain("'data-radio-admin-action': 'content'");
    expect(admin).toContain("'data-radio-admin-action': 'delete'");
    expect(admin).toContain("'data-radio-admin-action': 'url'");
    expect(admin).toContain("/content");
    expect(admin).toContain("/url");
    expect(admin).toContain("method: 'DELETE'");
    expect(admin).toContain("source.builtin");
    expect(admin).toContain("不可删除或更新内容");
    expect(store).toContain("export async function deleteRadioSource");
    expect(store).toContain("radio_builtin_readonly");
    expect(store).toContain("replaceRadioSourceUrl");
    expect(store).toContain("radio_health");
    expect(routes).toContain("handleDelete");
    expect(routes).toContain("handleContentUpdate");
    expect(routes).toContain("handleUrlUpdate");
    expect(routes).toContain('allowed: ["PATCH", "DELETE"]');
  });

  it("电台管理页内挂载电台范围配置同步，导出只取 radio 类型", () => {
    const admin = read("public/assets/radio-admin.js");
    const sync = read("public/assets/source-config-sync.js");
    const route = read("src/worker/routes/source-config-sync.ts");
    const store = read("src/worker/lib/source-config-sync.ts");
    expect(admin).toContain("import { mountSourceConfigSync } from './source-config-sync.js';");
    expect(admin).toContain("scope: 'radio'");
    expect(admin).toContain("radio-admin-sync");
    expect(sync).toContain("scope === 'radio'");
    expect(sync).toContain("/api/admin/source-config/export?type=radio");
    expect(sync).toContain("当前入口仅支持电台来源配置包");
    expect(route).toContain('searchParams.get("type")');
    expect(store).toContain('export async function exportSourceConfig(');
    expect(store).toContain('existing_builtin_source');
  });
});


describe("媒体所有权互斥：视频播放时音频让出所有权", () => {
  const audioSessionSource = read("public/assets/audio-session.js");
  const audioDockSource = read("public/assets/audio-dock.js");

  it("app.js 在文档捕获阶段监听 video 的 playing 并调用 suspendForVideo", () => {
    const start = app.indexOf("addEventListener('playing'");
    expect(start).toBeGreaterThanOrEqual(0);
    const listener = app.slice(start, start + 420);
    expect(listener).toContain("tagName");
    expect(listener).toContain("'VIDEO'");
    expect(listener).toContain("suspendForVideo");
    expect(listener).toMatch(/,\s*true\s*\)/);
    const dockStart = app.indexOf("function ensureAudioDock()");
    const ownerStart = app.indexOf("function bindVideoPlaybackOwnership", dockStart);
    expect(dockStart).toBeGreaterThanOrEqual(0);
    expect(ownerStart).toBeGreaterThan(dockStart);
    expect(app.slice(dockStart, ownerStart)).toContain("bindVideoPlaybackOwnership()");
    expect(app).toContain("let audioVideoOwnershipBound = false;");
  });

  it("audio-session.js 的 suspendForVideo 清空 current 并回到 idle，不保留可被空格恢复的音频所有权", () => {
    const start = audioSessionSource.indexOf("async function suspendForVideo()");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = audioSessionSource.slice(start, audioSessionSource.indexOf("\n  function destroy(", start));
    expect(body).toContain("current = null");
    expect(body).toContain("currentStreamId = ''");
    expect(body).toContain("pendingSeek = null");
    expect(body).toContain("positionItemId = ''");
    expect(body).toContain("setStatus('idle')");
    expect(body).toContain("releaseLeaseSafe(lease, false)");
    expect(body).not.toContain("setStatus(current && status !== 'idle' ? 'paused' : 'idle')");
    expect(body).not.toContain("updateMediaMetadata()");
  });

  it("audio-dock.js 的空格快捷键在 idle/unsupported 或视频活动时让位", () => {
    const helperStart = audioDockSource.indexOf("function hasActiveVideoPlayback(");
    expect(helperStart).toBeGreaterThanOrEqual(0);
    const helper = audioDockSource.slice(helperStart, helperStart + 520);
    expect(helper).toContain("querySelectorAll('video')");
    expect(helper).toContain("isConnected");
    expect(helper).toContain("closest('[hidden]')");
    expect(helper).toContain("readyState");

    const start = audioDockSource.indexOf("function handleSpaceShortcut(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = audioDockSource.slice(start, audioDockSource.indexOf("\n  function createMiniPlayer(", start));
    expect(body).toContain("hasActiveVideoPlayback(targetDoc)");
    expect(body).toContain("'idle'");
    expect(body).toContain("'unsupported'");
    expect(body.indexOf("hasActiveVideoPlayback(targetDoc)"))
      .toBeLessThan(body.indexOf("event.preventDefault"));
  });
});
