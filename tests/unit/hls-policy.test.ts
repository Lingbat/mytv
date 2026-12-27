import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const {hlsPolicy, videoPreloadMode, VIDEO_PRELOAD_MODE_KEY} = await import(pathToFileURL(resolve('public/assets/hls-policy.js')).href);

describe("shared HLS playback policy", () => {
  it("keeps health-based targets inside the VOD range", () => {
    for (const [target, expected] of [[1,12],[18,18],[24,24],[80,36],[NaN,24]]) {
      const config = hlsPolicy({target}, {});
      expect(config.maxBufferLength).toBe(expected);
      expect(config.maxLiveSyncPlaybackRate).toBeUndefined();
      expect(config.capLevelToPlayerSize).toBe(true);
      expect(config.startFragPrefetch).toBe(true);
    }
    expect(hlsPolicy({warm:true}, {}).startFragPrefetch).toBe(false);
  });
  it("reserves catch-up for live playback", () => {
    expect(hlsPolicy({live:true},{})).toMatchObject({
      lowLatencyMode:true,maxBufferLength:30,liveSyncDurationCount:3,liveMaxLatencyDurationCount:6,maxLiveSyncPlaybackRate:1.05,
    });
  });
  it("reduces work on constrained connections and devices", () => {
    for(const device of [{connection:{saveData:true}},{deviceMemory:2},{connection:{effectiveType:"2g"}}]){
      expect(hlsPolicy({live:true},device)).toMatchObject({
        lowLatencyMode:false,maxBufferLength:12,maxBufferSize:12*1024*1024,maxLiveSyncPlaybackRate:1,startFragPrefetch:false,
      });
    }
    expect(hlsPolicy({target:36},{connection:{type:"cellular"}}).maxBufferLength).toBe(18);
  });

  it("reads the optional preference when a player is created", () => {
    const storage = new Map();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) });
    try {
      expect(videoPreloadMode()).toBe("balanced");
      storage.set(VIDEO_PRELOAD_MODE_KEY, "save-data");
      expect(hlsPolicy({}, {})).toMatchObject({ maxBufferLength: 12, startFragPrefetch: false });
      expect(hlsPolicy({ preloadMode: "smooth" }, {})).toMatchObject({
        maxBufferLength: 24, startFragPrefetch: true,
      });
      storage.set(VIDEO_PRELOAD_MODE_KEY, "invalid");
      expect(videoPreloadMode()).toBe("balanced");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("runs the bundled latency controller against a four-second live playlist", () => {
  const scope:any = { URL, performance, console, setTimeout, clearTimeout, setInterval, clearInterval };
  scope.self = scope;
  runInNewContext(readFileSync("public/assets/vendor/hls.min.js", "utf8"), scope);
  for (const limited of [false,true]) {
    const hls = new scope.Hls({...hlsPolicy({live:true}, {connection:{saveData:limited}}), enableWorker:false});
    try {
      Object.defineProperty(hls,"latestLevelDetails",{value:{live:true, edge:100, age:0, targetduration:4}});
      let end = 96;
      const media = Object.assign(new EventTarget(), {currentTime:86, playbackRate:1,
        buffered:{length:1,start:()=>80,end:()=>end}});
      hls.latencyController.onMediaAttached(null, {media});
      const rate = (at:number) => {
        media.currentTime=at;
        media.dispatchEvent(new Event("timeupdate"));
        return media.playbackRate;
      };
      expect(rate(86)).toBe(limited ? 1 : 1.05);
      expect(rate(88)).toBe(1);
      end=86.4;
      expect(rate(86)).toBe(1);
    } finally {hls.destroy();}
  }
});
