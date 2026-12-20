import type { Env } from "../env";
import { DEFAULT_SOURCE_M3U } from "../../data/default-source";
import { HttpError, json, requireMethod } from "../lib/http";
import { requireAuth } from "../lib/session";
import { readTextLimited } from "../lib/upstream";

const DAY = 86400000;
type Programme = { start: number; end: number; title: string; archive?: string };
type Guide = { source: string; programmes: Programme[] };
type Row = Record<string, unknown>;
export const chinaDay = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0,10);
export function guideName(raw: string) {
  const name = raw.normalize("NFKC").trim();
  const cctv = /^CCTV-?(1[0-7]|[1-9])(\+)?(?:\s|$)/i.exec(name);
  if (cctv) return "CCTV" + cctv[1] + (cctv[2] || "");
  return name.replace(/^CETV-1$/, "CETV1");
}
// Do not send arbitrary private playlist names, credentials or channel URLs upstream.
const names = new Set(Array.from(DEFAULT_SOURCE_M3U.matchAll(/tvg-name="([^"]+)"/g), m => guideName(m[1])));
function clock(day: number, value: unknown) {
  if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
  const [h,m] = value.split(":").map(Number);
  return day + (h * 60 + m) * 60000;
}
export function parseGuide(rows: unknown, date: string, official = false) {
  const day = Date.parse(date+"T00:00:00+08:00");
  const out: Programme[] = [];
  if (!Array.isArray(rows) || !Number.isFinite(day)) return out;
  for (const row of rows.slice(0,360)) {
    if (!row || typeof row.title !== "string") continue;
    const title = row.title.replace(/\s+/g," ").trim().slice(0,160);
    if (!title || /^(精彩节目|暂无节目|节目预告|未知节目)$|暂未提供节目/.test(title)) continue;
    const start = official ? Number(row.startTime)*1000 : clock(day,row.start);
    let end = official ? Number(row.endTime)*1000 : clock(day,row.end);
    if (!official && ["00:00","23:59","24:00"].includes(row.end)) end = day + DAY;
    if (!(start >= day && start < day+DAY && end > start && end <= day+DAY*2)) continue;
    const item: Programme = { start, end, title };
    // A programme's public archive is not necessarily a replay of that episode.
    if (official && typeof row.columnBackvideourl === "string" &&
        /^https:\/\/tv\.cctv\.com\/lm\/[\w-]+\/videoset\/$/.test(row.columnBackvideourl)) {
      item.archive = row.columnBackvideourl;
    }
    out.push(item);
  }
  return out.sort((a,b) => a.start-b.start).filter((p,i,a) => !i || p.start !== a[i-1].start);
}
async function load(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(3600), redirect: "manual", cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) { await r.body?.cancel(); throw new Error("epg_provider"); }
  return JSON.parse(await readTextLimited(r,512*1024)) as Row;
}
async function query(name: string, date: string): Promise<Guide> {
  if (/^CCTV\d+\+?$/.test(name)) {
    try {
      const code = name.toLowerCase().replace("+","plus");
      const data = await load("https://api.cntv.cn/epg/getEpgInfoByChannelNew?serviceId=tvcctv&c="+code+"&d="+date.replaceAll("-",""));
      const programmes = parseGuide((data.data as Record<string,Row>)?.[code]?.list,date,true);
      if (programmes.length) return {source:"央视网",programmes};
    } catch { /* Try the general guide. */ }
  }
  const data = await load("https://epg.112114.xyz/?ch="+encodeURIComponent(name)+"&date="+date);
  const programmes = data.date === date ? parseGuide(data.epg_data,date) : [];
  return {source:"112114",programmes};
}
const cache = new Map<string,{until:number; guide:Guide}>();
export async function epgRoutes(request: Request, env: Env, pathname: string) {
  if (pathname !== "/api/epg") return null;
  requireMethod(request,["GET"]);
  await requireAuth(request,env);
  const params = new URL(request.url).searchParams;
  const name = guideName((params.get("ch") || "").slice(0,100));
  const day = Number(params.get("day")||"0");
  if (![-1,0,1].includes(day) || !name) throw new HttpError(400,"bad_epg","节目单参数无效");
  const date = chinaDay(Date.now()+day*DAY);
  if (!names.has(name)) return json({date,programmes:[],source:""});
  const key = date + ":" + name;
  const stored = cache.get(key);
  if (stored && stored.until > Date.now()) return json({date,...stored.guide});
  try {
    const guide = await query(name,date);
    if (cache.size >= 150) cache.delete(cache.keys().next().value!);
    cache.set(key,{until:Date.now()+(guide.programmes.length?900000:120000),guide});
    return json({date,...guide});
  } catch {
    if (stored) return json({date,...stored.guide,stale:true});
    throw new HttpError(502,"guide_offline","节目单暂时不可用");
  }
}
