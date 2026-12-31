import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(resolve("public/assets/vod.js"), "utf8");

describe("vod.js direct playback integration", () => {
  it("imports and normalizes direct grants before selecting a media path", () => {
    expect(source).toMatch(/import\s*\{\s*normalizeDirectGrant\s*\}\s*from\s*['"]\.\/direct-media\.js['"]/);
    expect(source).toMatch(/grant\s*&&\s*grant\.mode\s*===\s*['"]direct['"]/);
    expect(source).toMatch(/direct\s*=\s*normalizeDirectGrant\s*\(\s*grant\s*\)/);
    expect(source).toMatch(/if\s*\(\s*!direct\s*\)\s*\{\s*failure\s*\(\s*0\s*,\s*['"]direct['"]\s*,\s*DIRECT_GRANT_ERROR\s*\)/);

    const directIndex = source.indexOf("grant.mode==='direct'");
    expect(source.slice(Math.max(0, directIndex - 100), directIndex)).toContain("lease=grant.leaseId");
  });

  it("uses video.src for direct progressive media and keeps prefetch loaders off", () => {
    expect(source).toMatch(/const mediaUrl\s*=\s*directPlayback\?\(direct\?direct\.url:''\)/);
    expect(source).toMatch(/if\s*\(\s*directPlayback\s*&&\s*direct\?\.kind\s*===\s*['"]progressive['"]\s*\)\s*\{\s*video\.src\s*=\s*direct\.url\s*;\s*run\(\)\s*;/);
    expect(source).toMatch(/if\s*\(\s*warm\s*&&\s*!directPlayback\s*\)\s*\{\s*const loaders\s*=\s*createPrefetchLoaders/);
  });

  it("disables probe, prefetch and recovery for direct playback and reports no proxy fallback", () => {
    expect(source).toMatch(/const canTry\s*=\s*\(\)\s*=>\s*current\(\)\s*&&\s*!directPlayback/);
    expect(source).toMatch(/function scheduleProbe\s*\(\)\s*\{\s*if\s*\(\s*directPlayback\s*\|\|/);
    expect(source).toMatch(/function startPrefetch\s*\(episode\)\s*\{\s*if\s*\(\s*directPlayback\s*\)\s*return\s*;/);
    expect(source).toMatch(/if\s*\(\s*directPlayback\s*\)\s*\{\s*showFailure\s*\(/);
    expect(source).toMatch(/reason\s*===\s*['"]direct['"]\s*\?/);
    expect(source).toContain("当前来源为浏览器直连，媒体 CORS、HTTPS、格式或网络不支持；不会自动回退代理");
    expect(source).toContain("当前来源为浏览器直连，播放凭据无效；不会自动回退代理");
  });

  it("renews direct leases every 45 seconds with CSRF-capable POST and clears on cleanup", () => {
    expect(source).toContain("const DIRECT_RENEW_INTERVAL_MS=45000");
    expect(source).toMatch(/api\('\/api\/play\/renew',\{\s*method:'POST',redirectOn401:false,body:\{leaseId:expectedLease\}/);
    expect(source).toContain("which attaches the session CSRF token to this POST");
    const scheduleIndex = source.indexOf("const scheduleDirectRenew=()=>");
    const cleanupIndex = source.indexOf("const clearTimers=()=>", scheduleIndex);
    expect(scheduleIndex).toBeGreaterThan(-1);
    const renewBlock = source.slice(scheduleIndex, cleanupIndex);
    expect(renewBlock).toContain("if(e?.status===403||e?.code==='lease_invalid')");
    expect(renewBlock).toContain("failure(403,'direct',DIRECT_GRANT_ERROR)");
    expect(renewBlock).toContain("scheduleDirectRenew();");
    expect(renewBlock).not.toContain("recover(");
    expect(renewBlock).not.toContain("startPrefetch(");
    expect(renewBlock).not.toContain("/p/");
    expect(source).toMatch(/cleanupPlayback=\(\)=>\{\s*clearDirectRenew\(\);/);
    expect(source).toMatch(/handled=true;clearTimers\(\);clearDirectRenew\(\);/);
  });

  it("shows strict_direct_unavailable from /api/play as a direct failure without fallback", () => {
    const catchIndex = source.indexOf("if(e?.code==='strict_direct_unavailable')");
    expect(catchIndex).toBeGreaterThan(-1);
    const block = source.slice(catchIndex, catchIndex + 260);
    expect(block).toContain("directPlayback=true;");
    expect(block).toContain("failure(403,'direct',text(e?.message)?e.message:DIRECT_GRANT_ERROR)");
    expect(block).not.toContain("recover(");
    expect(source).toContain("if(code===403&&!renewed){");
  });
});
