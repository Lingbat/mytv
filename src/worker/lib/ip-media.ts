import { DEFAULT_SOURCE_M3U } from "../../data/default-source";
import { validateSourceUrl } from "./safe-fetch";

/**
 * Optional outbound hop observer contracts for the legacy /p proxy.
 * Types live in this module so the normal Worker build has no runtime
 * dependency on the pilot telemetry collector.
 */
export interface ProxyHopObserver {
  /** Complete one hop; non-negative integer only when the full body was read. */
  complete(bytes: number | null): boolean;
  /** Wrap the real outbound response body; full read counts once, cancel/error is null. */
  observeResponse(response: Response): Response;
}

export interface ProxyEgressObserver {
  readonly enabled: boolean;
  readonly window: string;
  readonly layer: "worker";
  readonly attempted: boolean;
  readonly blocked: boolean;
  /** Begin one real outbound hop; each hop settles at most once. */
  beginHop(): ProxyHopObserver;
  /** Record one pre-egress block only when no real outbound attempt happened. */
  blockBeforeEgress(): boolean;
  /** Record an explicit pre-egress policy rejection (e.g. disallowed redirect). */
  markBlocked(): boolean;
}

// Only exact public IPv4 endpoints shipped with the app. No arbitrary socket targets.
const endpoints = new Set<string>([
  "http://173.208.155.26:82","http://173.208.155.26:88","http://173.208.179.74:82",
  "http://173.208.187.18:82","http://173.208.188.114:82","http://192.151.159.122:82",
  "http://198.204.234.58:82","http://69.30.230.130:82",
  "http://107.150.32.90:82",
  "http://107.150.39.250:82",
  "http://107.150.42.114:82",
  "http://107.150.50.82:81",
  "http://107.150.50.82:82",
  "http://107.150.55.138:82",
  "http://107.150.55.138:88",
  "http://107.150.60.122:88",
  "http://111.32.202.159",
  "http://112.13.111.156",
  "http://112.48.116.86",
  "http://117.148.189.78",
  "http://117.161.180.208",
  "http://120.237.39.10:9901",
  "http://142.54.162.26:82",
  "http://142.54.168.234:88",
  "http://142.54.178.42:88",
  "http://142.54.179.26:82",
  "http://142.54.179.26:88",
  "http://173.208.177.34:82",
  "http://173.208.190.226:88",
  "http://173.208.194.74:82",
  "http://173.208.214.74:82",
  "http://173.208.234.146:82",
  "http://173.208.236.114:82",
  "http://173.208.251.42:82",
  "http://173.208.251.42:88",
  "http://192.151.150.154:82",
  "http://192.151.152.210:82",
  "http://192.187.115.106:81",
  "http://192.187.126.162:82",
  "http://192.187.98.98:82",
  "http://198.204.228.218:82",
  "http://198.204.229.234:82",
  "http://198.204.230.114:82",
  "http://198.204.233.130:82",
  "http://198.204.240.250:82",
  "http://199.168.97.90:88",
  "http://204.12.207.154:82",
  "http://204.12.207.154:88",
  "http://204.12.221.218:82",
  "http://204.12.224.154:82",
  "http://204.12.230.74:82",
  "http://204.12.230.74:88",
  "http://204.12.241.18:82",
  "http://204.12.242.162:82",
  "http://208.110.86.66:82",
  "http://223.111.93.140",
  "http://223.95.56.25",
  "http://36.150.243.24",
  "http://36.163.112.137",
  "http://38.64.72.148",
  "http://63.141.224.162:82",
  "http://63.141.239.226:81",
  "http://63.141.239.226:88",
  "http://63.141.250.98:82",
  "http://69.197.135.170:82",
  "http://69.197.146.138:82",
  "http://69.197.146.146:82",
  "http://69.197.146.2:88",
  "http://69.197.181.106:88",
  "http://69.30.196.146:82",
  "http://69.30.211.138:82",
  "http://69.30.226.42:82",
  "http://69.30.245.194:82",
  "http://69.30.245.226:82",
  "http://69.30.245.51:88",
  "http://69.30.251.138:82",
  "http://69.30.251.138:88",
  "http://69.30.254.58:82",
  "http://74.91.16.250:82",
  "http://74.91.26.218:81"
]);
for (const line of DEFAULT_SOURCE_M3U.split(/\r?\n/)) {
  if (!/^http:\/\/\d+\.\d+\.\d+\.\d+[:/]/.test(line)) continue;
  try { endpoints.add(validateSourceUrl(line).origin); } catch { /* reserved address */ }
}

export function eligible(url: URL) {
  return endpoints.has(url.origin) && !url.username && !url.password;
}

// HTTP/1.0 with connection close avoids chunk framing. Reject unsupported
// responses instead of forwarding framing or compression bytes to the player.
export async function parseMedia(stream: ReadableStream<Uint8Array>, head: boolean) {
  const reader = stream.getReader();
  let prefix = "";
  let tail = new Uint8Array(0) as Uint8Array;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) throw Error("missing headers");
    let i = 0;
    while (i < value.length && !prefix.endsWith("\r\n\r\n")) {
      if (prefix.length >= 16384) throw Error("headers too large");
      prefix += String.fromCharCode(value[i++]);
    }
    if (prefix.endsWith("\r\n\r\n")) {
      tail = value.subarray(i);
      break;
    }
  }
  const [statusLine,...lines] = prefix.trimEnd().split("\r\n");
  const match = /^HTTP\/1\.[01] (200|206)\b/.exec(statusLine);
  if (!match) {
    const loc=prefix.match(/\r\nlocation: *([^\r\n]+)/i)?.[1];
    if (/^HTTP\/1\.[01] (301|302|303|307|308)\b/.test(statusLine) && loc)
      return new Response(null,{status:302,headers:{location:loc}});
    throw Error("invalid status");
  }
  const headers = new Headers();
  for (const line of lines) {
    const n = line.indexOf(":");
    if (n < 1) throw Error("invalid header");
    const key = line.slice(0,n).toLowerCase();
    if (["content-length","content-range","content-type","accept-ranges","transfer-encoding","content-encoding"].includes(key))
      headers.append(key,line.slice(n+1).trim());
  }
  if (headers.has("transfer-encoding") || (headers.get("content-encoding") || "identity") !== "identity") throw Error("unsupported encoding");
  const len = headers.get("content-length");
  if (len !== null && !/^\d+$/.test(len)) throw Error("invalid length");
  let remaining = len === null ? Infinity : Number(len);
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      let data = tail;
      tail = new Uint8Array(0);
      if (!data.length && remaining) {
        const next = await reader.read();
        if (next.done) {
          if (Number.isFinite(remaining)) throw Error("truncated");
          ctrl.close();
          return;
        }
        data = next.value;
      }
      if (data.length > remaining) throw Error("overflow");
      if (data.length) ctrl.enqueue(data);
      remaining -= data.length;
      if (!remaining) {
        ctrl.close();
        void reader.cancel().catch(()=>{});
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  });
  if (head) void body.cancel().catch(()=>{});
  return new Response(head ? null : body,{status:Number(match[1]),headers});
}

export async function fetchMedia(
  url: URL,
  method: string,
  headers: Headers,
  depth = 0,
  observer?: ProxyEgressObserver | null,
): Promise<Response> {
  if (depth > 3) {
    observer?.markBlocked();
    throw Error("redirect limit");
  }
  if (!eligible(url)) {
    observer?.markBlocked();
    throw Error("unsupported endpoint");
  }
  const {connect} = await import("cloudflare:sockets");
  const hop = observer?.beginHop();
  let socket;
  try {
    socket = connect({hostname:url.hostname,port:Number(url.port || 80)});
  } catch (error) {
    hop?.complete(null);
    throw error;
  }
  const close = () => { void socket.close().catch(()=>{}); };
  const timer = setTimeout(close, 10000);
  try {
    const writer = socket.writable.getWriter();
    const fields = Array.from(headers, ([name,value]) => name + ": " + value).join("\r\n");
    await writer.write(new TextEncoder().encode(
      method + " " + url.pathname + url.search + " HTTP/1.0\r\nHost: " + url.host +
      "\r\nConnection: close\r\nAccept-Encoding: identity\r\n" + fields + "\r\n\r\n"));
    writer.releaseLock();
    const response = await parseMedia(socket.readable,method === "HEAD");
    if(response.status===302){
      // parseMedia reads only headers for redirects; the original body was not
      // observed, so this hop must report bytes=null rather than guessing zero.
      hop?.complete(null);
      close();
      const next=new URL(response.headers.get("location")!,url);
      return fetchMedia(next,method,headers,depth+1,observer);
    }
    Object.defineProperty(response,"url",{value:url.href});
    return hop ? hop.observeResponse(response) : response;
  } catch (e) {
    hop?.complete(null);
    close();
    throw e;
  } finally { clearTimeout(timer); }
}

export async function requestMedia(
  target: URL,
  method: string,
  headers: Headers,
  allowed?: (url:URL)=>boolean,
  observer?: ProxyEgressObserver | null,
) {
  for (let attempt=0;attempt<5;attempt++) {
    if (allowed) {
      let permitted = false;
      try {
        permitted = allowed(target);
      } catch (error) {
        observer?.markBlocked();
        throw error;
      }
      if (!permitted) {
        observer?.markBlocked();
        throw Error("untrusted media host");
      }
    }
    try {
      validateSourceUrl(target.href);
    } catch (error) {
      observer?.markBlocked();
      throw error;
    }
    if (eligible(target)) {
      try { return await fetchMedia(target,method,headers,0,observer); }
      catch (e) {
        // Load balancers can rotate across several audited CDN endpoints.
        if (attempt<2 && e instanceof Error && e.message==="unsupported endpoint") continue;
        throw e;
      }
    }
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),10000);
    const hop = observer?.beginHop();
    let res: Response;
    try {
      res=await fetch(target.href,{method,headers,redirect:"manual",signal:controller.signal});
    } catch (error) {
      hop?.complete(null);
      throw error;
    } finally { clearTimeout(timer); }
    if (hop) {
      if (method === "HEAD") {
        // HEAD responses are not forwarded as bodies. A normal null body is a
        // measured zero; a misbehaving body would be unobserved, so use null.
        hop.complete(res.body ? null : 0);
      } else {
        res = hop.observeResponse(res);
      }
    }
    const loc=res.headers.get("location");
    if (!loc || ![301,302,303,307,308].includes(res.status)) return res;
    void res.body?.cancel().catch(()=>{});
    target=new URL(loc,target);
  }
  observer?.markBlocked();
  throw Error("redirect limit");
}
