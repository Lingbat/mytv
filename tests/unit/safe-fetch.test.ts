import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/worker/lib/http";
import { assertSafeUrl, safeFetchBytes, safeFetchText, validateSourceUrl } from "../../src/worker/lib/safe-fetch";
import { decodeRemoteText } from "../../src/worker/lib/text-encoding";

const PUBLIC_V4 = "93.184.216.34";

type DohProvider = "cloudflare" | "google";

function isDohHost(hostname: string): boolean {
  return hostname === "cloudflare-dns.com" || hostname === "dns.google";
}

function dohJson(type: "A" | "AAAA", data?: string[]) {
  if (type === "A") {
    return Response.json({
      Status: 0,
      Answer: (data ?? [PUBLIC_V4]).map((value) => ({ type: 1, data: value })),
    });
  }
  return Response.json({
    Status: 0,
    Answer: (data ?? []).map((value) => ({ type: 28, data: value })),
  });
}

function stubDns(
  handler: (type: "A" | "AAAA", host: string, provider: DohProvider) => Response | Promise<Response>,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (isDohHost(url.hostname)) {
      return handler(
        (url.searchParams.get("type") as "A" | "AAAA") ?? "A",
        url.searchParams.get("name") ?? "",
        url.hostname === "dns.google" ? "google" : "cloudflare",
      );
    }
    throw new Error("unexpected target fetch " + url.hostname);
  });
}

function utf16Bytes(text: string, littleEndian: boolean, bom = true): Uint8Array<ArrayBuffer> {
  const units: number[] = bom ? [0xfeff] : [];
  for (let index = 0; index < text.length; index += 1) units.push(text.charCodeAt(index));
  const bytes = new Uint8Array(new ArrayBuffer(units.length * 2));
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    bytes[index * 2] = littleEndian ? unit & 0xff : (unit >>> 8) & 0xff;
    bytes[index * 2 + 1] = littleEndian ? (unit >>> 8) & 0xff : unit & 0xff;
  }
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

const ascii = (value: string) => new TextEncoder().encode(value);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fail-closed DNS/SSRF protection", () => {
  it.each([
    ["503", () => new Response("unavailable", { status: 503 })],
    ["network error", () => Promise.reject(new Error("dns timeout"))],
    ["malformed JSON", () => new Response("not json", { status: 200 })],
    ["no answers", () => Response.json({ Status: 0, Answer: [] })],
    ["NXDOMAIN", () => Response.json({ Status: 3, Answer: [] })],
  ])("rejects the host and never fetches it when DoH returns %s", async (_label, response) => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return response();
      throw new Error("blocked target should not be fetched");
    });
    vi.stubGlobal("fetch", fetcher);
    const host = `doh-${Math.random().toString(36).slice(2)}.example`;
    await expect(assertSafeUrl(`https://${host}/file.json`)).rejects.toMatchObject({
      status: 502,
      code: "source_dns_unavailable",
    });
    expect(fetcher.mock.calls.every(([input]) => isDohHost(new URL(String(input)).hostname)))
      .toBe(true);
  });

  it("rejects after a DoH timeout instead of falling through to the target", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }
      throw new Error("blocked target should not be fetched");
    });
    vi.stubGlobal("fetch", fetcher);
    const pending = assertSafeUrl("https://doh-timeout.example/file.json");
    const assertion = expect(pending).rejects.toMatchObject({
      status: 502,
      code: "source_dns_unavailable",
    });
    await vi.advanceTimersByTimeAsync(2_600);
    await assertion;
    expect(fetcher.mock.calls.filter(([input]) =>
      new URL(String(input)).hostname === "doh-timeout.example")).toHaveLength(0);
    expect(fetcher.mock.calls.some(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toBe(true);
  });

  it("rejects a hostname when either the A or AAAA DNS query is unavailable", async () => {
    const fetcher = stubDns((type) => (
      type === "A" ? dohJson("A") : new Response("unavailable", { status: 503 })
    ));
    vi.stubGlobal("fetch", fetcher);
    await expect(assertSafeUrl("https://doh-partial-failure.example/file.json"))
      .rejects.toMatchObject({ status: 502, code: "source_dns_unavailable" });
    expect(fetcher.mock.calls.some(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toBe(true);
  });

  it("uses dns.google fallback when Cloudflare DoH is unavailable", async () => {
    const target = "https://doh-fallback.example/list.txt";
    let targetRequests = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") return new Response("{}", { status: 503 });
      if (url.hostname === "dns.google") {
        return dohJson(url.searchParams.get("type") as "A" | "AAAA");
      }
      if (url.href === target) {
        targetRequests += 1;
        return new Response("ok", { status: 200 });
      }
      throw new Error("unexpected host " + url.hostname);
    });
    vi.stubGlobal("fetch", fetcher);

    await expect(assertSafeUrl(target, true)).resolves.toMatchObject({ hostname: "doh-fallback.example" });
    expect(targetRequests).toBe(0);
    expect(fetcher.mock.calls.filter(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toHaveLength(2);
    await expect(safeFetchText(target, { httpsOnly: true })).resolves.toMatchObject({ text: "ok" });
    expect(targetRequests).toBe(1);
  });

  it("does not call the backup DoH when the primary answer is private", async () => {
    const fetcher = stubDns((type, _host, provider) => {
      if (provider === "google") throw new Error("backup DoH must not be called");
      return dohJson(type, type === "A" ? ["127.0.0.1"] : []);
    });
    vi.stubGlobal("fetch", fetcher);

    await expect(assertSafeUrl("https://doh-primary-private.example/file.json"))
      .rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    expect(fetcher.mock.calls.filter(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toHaveLength(0);
  });

  it("rejects when the primary DoH is unavailable and the backup returns a private address", async () => {
    const fetcher = stubDns((type, _host, provider) => (
      provider === "cloudflare"
        ? new Response("unavailable", { status: 503 })
        : dohJson(type, type === "A" ? ["10.0.0.8"] : [])
    ));
    vi.stubGlobal("fetch", fetcher);

    await expect(assertSafeUrl("https://doh-backup-private.example/file.json"))
      .rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    expect(fetcher.mock.calls.some(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toBe(true);
  });

  it("fails closed when both DoH providers are unavailable", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return new Response("{}", { status: 503 });
      throw new Error("target must not be fetched");
    });
    vi.stubGlobal("fetch", fetcher);

    await expect(assertSafeUrl("https://doh-both-unavailable.example/file.json"))
      .rejects.toMatchObject({ status: 502, code: "source_dns_unavailable" });
    const hosts = fetcher.mock.calls.map(([input]) => new URL(String(input)).hostname);
    expect(hosts).toContain("cloudflare-dns.com");
    expect(hosts).toContain("dns.google");
    expect(hosts).not.toContain("doh-both-unavailable.example");
  });

  it("rejects private, documentation and IPv6 ULA answers", async () => {
    const cases: Array<{ host: string; a?: string[]; aaaa?: string[] }> = [
      { host: "dns-private-v4.example", a: ["127.0.0.1"] },
      { host: "dns-reserved-v4.example", a: ["192.0.2.10"] },
      { host: "dns-ula-v6.example", a: [], aaaa: ["fc00::1"] },
    ];
    for (const item of cases) {
      vi.stubGlobal("fetch", stubDns((type) => dohJson(type, type === "A" ? item.a : item.aaaa)));
      await expect(assertSafeUrl(`https://${item.host}/file.json`)).rejects.toMatchObject({
        status: 400,
        code: "unsafe_source_url",
      });
    }
  });

  it("allows a public IPv4-only answer and fetches it once validated", async () => {
    const target = "https://dns-v4-only.example/list.txt";
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return dohJson(url.searchParams.get("type") as "A" | "AAAA");
      if (url.hostname === "dns-v4-only.example") return new Response("ok", { status: 200 });
      throw new Error("unexpected host");
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(safeFetchText(target, { httpsOnly: true })).resolves.toMatchObject({
      text: "ok",
      encoding: "utf-8",
      finalUrl: target,
    });
    expect(fetcher.mock.calls.some(([input]) => String(input) === target)).toBe(true);
    expect(fetcher.mock.calls.some(([input]) =>
      new URL(String(input)).hostname === "dns.google")).toBe(false);
  });

  it("rejects private IP literals for HTTP config reads too", async () => {
    for (const target of ["http://127.0.0.1/config", "http://[::1]/config", "http://10.0.0.8/config"]) {
      await expect(assertSafeUrl(target)).rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    }
  });
});

describe("caller URL validation before fetch", () => {
  it("validates the initial URL and every redirect hop before fetching", async () => {
    const initial = "https://93.184.216.34/list.txt";
    const next = "https://93.184.216.35/redirected.txt";
    const events: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      events.push(`fetch:${url}`);
      if (url === initial) return Response.redirect(next, 302);
      if (url === next) return new Response("ok", { status: 200 });
      throw new Error("unexpected target");
    });
    vi.stubGlobal("fetch", fetcher);
    const validateUrl = vi.fn((url: URL) => {
      events.push(`validate:${url.href}`);
    });

    await expect(safeFetchText(initial, { httpsOnly: true, validateUrl })).resolves.toMatchObject({
      text: "ok",
      finalUrl: next,
    });
    expect(events).toEqual([
      `validate:${initial}`,
      `fetch:${initial}`,
      `validate:${next}`,
      `fetch:${next}`,
    ]);
  });

  it("stops before fetching a redirect hop rejected by URL validation", async () => {
    const initial = "https://93.184.216.34/list.txt";
    const media = "https://93.184.216.35/video/a.mp4";
    const fetcher = vi.fn(async () => Response.redirect(media, 302));
    vi.stubGlobal("fetch", fetcher);
    const validateUrl = vi.fn((url: URL) => {
      if (url.hostname !== "93.184.216.34") {
        throw new HttpError(502, "blocked_hop", "重定向目标不被允许");
      }
    });

    await expect(safeFetchText(initial, { httpsOnly: true, validateUrl })).rejects.toMatchObject({
      status: 502,
      code: "blocked_hop",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(validateUrl.mock.calls.map(([url]) => url.href)).toEqual([initial, media]);
  });

  it("reads public HTTP config URLs with an IDN host and no file suffix", async () => {
    const input = "http://中文.example/config";
    const normalized = new URL(input).href;
    expect(validateSourceUrl(input).href).toBe(normalized);
    const fetcher = vi.fn(async (request: RequestInfo | URL) => {
      const url = new URL(String(request));
      if (isDohHost(url.hostname)) {
        return dohJson(url.searchParams.get("type") as "A" | "AAAA");
      }
      if (url.href === normalized) return new Response("ok", { status: 200 });
      throw new Error("unexpected target " + url.href);
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(safeFetchText(input)).resolves.toMatchObject({ text: "ok", finalUrl: normalized });
  });

  it("allows an HTTP config redirect but rejects the next private-IP hop before fetching it", async () => {
    const initial = "http://1.1.1.1/config";
    const blocked = "http://127.0.0.1/secret";
    const fetcher = vi.fn(async (request: RequestInfo | URL) => {
      if (String(request) === initial) return Response.redirect(blocked, 302);
      throw new Error("blocked hop must not be fetched");
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(safeFetchText(initial)).rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps httpsOnly strict for media and plugin callers", async () => {
    await expect(safeFetchText("http://1.1.1.1/list", { httpsOnly: true }))
      .rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
  });
});

describe("explicit remote text decoding", () => {
  const xmlPrefix = '<?xml version="1.0" encoding="gb18030"?><rss><name>';
  const xmlSuffix = "</name></rss>";

  it("honors UTF-8/UTF-16 BOMs and UTF-16 signatures", () => {
    const utf8 = concat(new Uint8Array([0xef, 0xbb, 0xbf]), ascii("<rss>中文</rss>"));
    expect(decodeRemoteText(utf8)).toEqual({ text: "<rss>中文</rss>", encoding: "utf-8" });

    const le = utf16Bytes('<?xml version="1.0" encoding="utf-16"?><rss>中文</rss>', true);
    expect(decodeRemoteText(le, "application/xml")).toEqual({
      text: '<?xml version="1.0" encoding="utf-16"?><rss>中文</rss>',
      encoding: "utf-16le",
    });

    const beNoBom = utf16Bytes('<?xml version="1.0" encoding="utf-16"?><rss>中文</rss>', false, false);
    expect(decodeRemoteText(beNoBom)).toEqual({
      text: '<?xml version="1.0" encoding="utf-16"?><rss>中文</rss>',
      encoding: "utf-16be",
    });
  });

  it("honors GB18030/GBK declarations and Content-Type charsets", () => {
    const gb = concat(ascii(xmlPrefix), new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), ascii(xmlSuffix));
    expect(decodeRemoteText(gb, "application/xml")).toEqual({
      text: `${xmlPrefix}中文${xmlSuffix}`,
      encoding: "gb18030",
    });

    const gbkNoDeclaration = concat(ascii("<rss><name>"), new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), ascii("</name></rss>"));
    expect(decodeRemoteText(gbkNoDeclaration, 'application/xml; charset="GBK"')).toEqual({
      text: "<rss><name>中文</name></rss>",
      encoding: "gb18030",
    });
  });

  it("honors Big5 declarations and rejects unsupported or corrupt byte streams", () => {
    const big5 = concat(
      ascii('<?xml version="1.0" encoding="big5"?><rss><name>'),
      new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5]),
      ascii("</name></rss>"),
    );
    expect(decodeRemoteText(big5, "application/xml")).toEqual({
      text: '<?xml version="1.0" encoding="big5"?><rss><name>中文</name></rss>',
      encoding: "big5",
    });

    const unsupported = ascii('<?xml version="1.0" encoding="shift_jis"?><rss/>');
    expect(() => decodeRemoteText(unsupported, "application/xml")).toThrowError(
      expect.objectContaining({ status: 422, code: "unsupported_text_encoding" }),
    );
    const corrupt = concat(ascii("<rss>"), new Uint8Array([0xc3, 0x28]), ascii("</rss>"));
    expect(() => decodeRemoteText(corrupt, "application/xml; charset=utf-8")).toThrowError(
      expect.objectContaining({ status: 422, code: "text_decode_failed" }),
    );
    const conflict = concat(
      new Uint8Array([0xef, 0xbb, 0xbf]),
      ascii('<?xml version="1.0" encoding="gb18030"?><rss/>'),
    );
    expect(() => decodeRemoteText(conflict, "application/xml")).toThrowError(
      expect.objectContaining({ status: 422, code: "text_encoding_conflict" }),
    );
  });

  it("safeFetchText decodes an upstream UTF-16 XML body end to end", async () => {
    const host = "dns-utf16.example";
    const body = utf16Bytes('<?xml version="1.0" encoding="utf-16"?><rss><name>中文</name></rss>', true);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (isDohHost(url.hostname)) return dohJson(url.searchParams.get("type") as "A" | "AAAA");
      return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
    }));
    await expect(safeFetchText(`https://${host}/api.php/provide/vod/?at=xml`, { httpsOnly: true }))
      .resolves.toMatchObject({
        text: '<?xml version="1.0" encoding="utf-16"?><rss><name>中文</name></rss>',
        encoding: "utf-16le",
      });
  });
});

describe("binary-safe fetch", () => {
  it("safeFetchBytes preserves raw binary bytes and does not pre-decode UTF-8", async () => {
    const target = "https://1.1.1.1/config-image";
    const raw = new Uint8Array([0xff, 0xd8, 0x00, 0xc3, 0xfe]);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === target) {
        return new Response(raw, { headers: { "content-type": "image/x-ms-bmp" } });
      }
      throw new Error("unexpected target " + String(input));
    }));
    const fetched = await safeFetchBytes(target, { maxBytes: 1024 * 1024 });
    expect(Array.from(fetched.bytes)).toEqual(Array.from(raw));
    expect(fetched).toMatchObject({ finalUrl: target, contentType: "image/x-ms-bmp" });
    await expect(safeFetchText(target)).rejects.toMatchObject({ status: 422, code: "text_decode_failed" });
  });

  it("safeFetchBytes rejects a private redirect hop before fetching it", async () => {
    const initial = "http://1.1.1.1/config-image";
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === initial) return Response.redirect("http://127.0.0.1/secret", 302);
      throw new Error("blocked hop must not be fetched");
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(safeFetchBytes(initial)).rejects.toMatchObject({ status: 400, code: "unsafe_source_url" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
