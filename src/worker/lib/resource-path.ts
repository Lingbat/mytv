import { sha256Hex } from "./crypto";

// hls.js compares overlapping segment paths between live reloads, ignoring
// query strings. Keep the encrypted grant fresh without renaming the segment.
export async function childPath(lease: string, url: string) {
  return "/p/media/" + (await sha256Hex(JSON.stringify([lease,new URL(url).pathname]))).slice(0,32);
}

export function proxyGrant(pathname: string, url: string) {
  if (/^\/p\/media\/[a-f0-9]{32}$/.test(pathname)) {
    const grants = new URL(url).searchParams.getAll("t");
    return grants.length === 1 ? grants[0] : "";
  }
  return pathname.startsWith("/p/") ? pathname.slice(3) : "";
}
