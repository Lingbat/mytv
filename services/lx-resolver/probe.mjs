#!/usr/bin/env node
/**
 * 0.15.0 洛雪音源探针：
 *   1) 静态审查：头部元数据、出网域名、顶会动作、可疑 API
 *   2) 沙箱初始化：在 QuickJS LX 宿主中加载脚本，读取 inited.sources
 *   3) 可选 --live：真实搜索/取链 + 首字节探测（需联网）
 *
 * 产物仅用于技术验证，不写入仓库；不记录完整播放直链与查询参数。
 */

import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createLxHost, parseLxScriptMeta } from "./lx-host.mjs";

function parseArgs(argv) {
  const args = { dir: "", scripts: [], live: false, keyword: "晴天", samples: "", out: "", timeout: 20000 };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--dir") args.dir = argv[++i] || "";
    else if (item === "--scripts") args.scripts = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (item === "--live") args.live = true;
    else if (item === "--keyword") args.keyword = argv[++i] || "晴天";
    else if (item === "--samples") args.samples = argv[++i] || "";
    else if (item === "--out") args.out = argv[++i] || "";
    else if (item === "--timeout") args.timeout = Number(argv[++i]) || 20000;
  }
  return args;
}

function staticReview(script) {
  const hosts = Array.from(new Set(Array.from(script.matchAll(/https?:\/\/([a-zA-Z0-9._-]+)/g), (m) => m[1].toLowerCase()))).sort();
  const actions = Array.from(new Set(Array.from(script.matchAll(/actions\s*:\s*\[([^\]]*)\]/g), (m) => m[1].replace(/['"\s]/g, ""))));
  const dangerous = ["eval(", "new Function", "require(", "child_process", "process.env", "XMLHttpRequest", "import("].filter((token) => script.includes(token));
  const minified = script.split("\n").length < 20;
  return { hosts, actions, dangerous, minified };
}

function pickQualities(source, samplesQuality) {
  const available = Array.isArray(source.qualitys) ? source.qualitys : [];
  const preferred = ["320k", "128k", "flac", "192k", "flac24bit", "hires"];
  const ordered = preferred.filter((q) => available.includes(q));
  for (const q of available) if (!ordered.includes(q)) ordered.push(q);
  return ordered.slice(0, 2);
}

async function probePlayableUrl(url, platform) {
  const referers = {
    kw: "https://www.kuwo.cn/",
    kg: "https://www.kugou.com/",
    tx: "https://y.qq.com/",
    wy: "https://music.163.com/",
    mg: "https://music.migu.cn/",
  };
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      headers: {
        Range: "bytes=0-4095",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        Referer: referers[platform] || "",
      },
      signal: AbortSignal.timeout(12000),
    });
    const buffer = new Uint8Array(await response.arrayBuffer());
    return {
      ok: response.status === 200 || response.status === 206,
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      bytes: buffer.byteLength,
      ms: Date.now() - startedAt,
    };
  } catch (error) {
    return { ok: false, status: 0, contentType: "", bytes: 0, ms: Date.now() - startedAt, error: String(error?.message || error) };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir) {
    console.error("用法: node services/lx-resolver/probe.mjs --dir <脚本目录> [--scripts a.js,b.js] [--live] [--samples file.json] [--out report.json]");
    process.exit(1);
  }
  const files = (await readdir(args.dir)).filter((name) => name.endsWith(".js") && (!args.scripts.length || args.scripts.includes(name))).sort();
  const samples = args.samples ? JSON.parse(await readFile(args.samples, "utf8")) : {};
  const report = { generatedAt: new Date().toISOString(), live: args.live, keyword: args.keyword, scripts: [] };

  for (const name of files) {
    const script = await readFile(path.join(args.dir, name), "utf8");
    const meta = parseLxScriptMeta(script, name);
    const review = staticReview(script);
    const entry = { file: name, meta, review, init: null, searches: [], resolves: [], requests: [], logs: [] };
    const startedAt = Date.now();
    try {
      const host = await createLxHost({
        script,
        filename: name,
        ...(args.live ? {} : { fetchImpl: async () => new Response("{}", { status: 500 }) }),
        limits: { requestTimeoutMs: 8000, callTimeoutMs: args.timeout, initTimeoutMs: 5000 },
      });
      entry.init = {
        ok: true,
        ms: Date.now() - startedAt,
        sources: Object.fromEntries(Object.values(host.sources).map((source) => [source.id, { actions: source.actions, qualitys: source.qualitys }])),
      };
      if (args.live) {
        const sourceList = Object.values(host.sources);
        for (const source of sourceList) {
          if (source.actions.includes("search")) {
            const t0 = Date.now();
            try {
              const result = await host.call("search", { source: source.id, info: { keyword: args.keyword, page: 1, limit: 3 } });
              const list = Array.isArray(result) ? result : [];
              entry.searches.push({ source: source.id, ok: true, ms: Date.now() - t0, count: list.length, sample: list[0] ? { name: list[0].name, singer: list[0].singer, albumName: list[0].albumName, hasMeta: Boolean(list[0].meta) } : null });
            } catch (error) {
              entry.searches.push({ source: source.id, ok: false, ms: Date.now() - t0, error: String(error?.message || error).slice(0, 160) });
            }
          }
          const sample = samples[source.id];
          if (!sample || !source.actions.includes("musicUrl")) continue;
          const qualities = pickQualities(source);
          let lastError = "";
          let done = false;
          for (const quality of qualities) {
            if (done) break;
            const t0 = Date.now();
            try {
              const url = await host.call("musicUrl", { source: source.id, info: { type: quality, musicInfo: sample } });
              const probe = await probePlayableUrl(url, source.id);
              entry.resolves.push({
                source: source.id,
                quality,
                ok: probe.ok,
                ms: Date.now() - t0,
                urlHost: (() => { try { return new URL(url).hostname; } catch { return ""; } })(),
                urlScheme: url.split(":")[0],
                probe,
              });
              if (probe.ok) done = true;
            } catch (error) {
              lastError = String(error?.message || error).slice(0, 160);
              entry.resolves.push({ source: source.id, quality, ok: false, ms: Date.now() - t0, error: lastError });
            }
          }
        }
      }
      entry.requests = host.requestLog;
      entry.logs = host.logs.slice(0, 10);
      host.dispose();
    } catch (error) {
      entry.init = { ok: false, ms: Date.now() - startedAt, code: error?.code || error?.name || "error", error: String(error?.message || error).slice(0, 200) };
    }
    report.scripts.push(entry);
    const srcText = entry.init?.ok ? Object.entries(entry.init.sources).map(([id, s]) => id + ":" + s.actions.join("/")).join(" ") : (entry.init?.error || "");
    console.log((entry.init?.ok ? "OK  " : "FAIL") + " " + name.padEnd(16) + " " + String(entry.init?.ms ?? "-").padStart(4) + "ms  " + srcText);
    if (args.live) {
      for (const s of entry.searches) console.log("       search " + s.source + ": " + (s.ok ? s.count + " 条 " + s.ms + "ms" : "FAIL " + s.error));
      for (const r of entry.resolves) {
        console.log("       resolve " + r.source + " " + r.quality + ": " + (r.ok ? "OK " + r.probe.status + " " + r.probe.contentType + " " + r.probe.bytes + "B" : "FAIL " + (r.error || (r.probe && r.probe.status) || "")) + " " + r.ms + "ms");
      }
    }
  }

  if (args.out) {
    await writeFile(args.out, JSON.stringify(report, null, 2));
    console.log("report ->", args.out);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
