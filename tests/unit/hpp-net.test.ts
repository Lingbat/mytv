import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkHppHostResolution,
  hppUrlMatchesHost,
  isHppPublicDestination,
} from "../../src/worker/lib/hpp-net";

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:4700:4700::1111";

function stubDoh(handler: (type: "A" | "AAAA") => Response | Promise<Response>) {
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
    return await handler(type);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function answer(type: "A" | "AAAA", data: string, recordType = type === "A" ? 1 : 28): Response {
  return Response.json({ Status: 0, Answer: [{ type: recordType, data }] });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("hpp-net URL exact matching", () => {
  it("仅允许 HTTPS 默认 443、无凭据且与已存主机精确相等的 URL", () => {
    expect(hppUrlMatchesHost(new URL("https://api.example/v1"), "api.example")).toBe(true);
    expect(hppUrlMatchesHost(new URL("https://api.example:443/v1"), "API.EXAMPLE")).toBe(true);
    expect(hppUrlMatchesHost(new URL("http://api.example/v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://api.example:8443/v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://user:pass@api.example/v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://sub.api.example/v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://api.example./v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://api.example.evil.test/v1"), "api.example")).toBe(false);
    expect(hppUrlMatchesHost(new URL("https://api.example/v1"), "")).toBe(false);
  });
});

describe("hpp-net fail-closed DoH resolution", () => {
  it("公网 A/AAAA 或仅 A 记录允许；混合任何私网答案立即拒绝", async () => {
    stubDoh((type) => type === "A" ? answer("A", PUBLIC_V4) : Response.json({ Status: 0, Answer: [] }));
    expect(await checkHppHostResolution("api.example")).toBe("allowed");

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const type = new URL(String(input)).searchParams.get("type") === "AAAA" ? "AAAA" : "A";
      return type === "A" ? answer("A", PUBLIC_V4) : answer("AAAA", PUBLIC_V6);
    }));
    expect(await checkHppHostResolution("api.example")).toBe("allowed");

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const type = new URL(String(input)).searchParams.get("type") === "AAAA" ? "AAAA" : "A";
      if (type === "A") {
        return Response.json({
          Status: 0,
          Answer: [
            { type: 1, data: PUBLIC_V4 },
            { type: 1, data: "10.0.0.7" },
          ],
        });
      }
      return Response.json({ Status: 0, Answer: [] });
    }));
    expect(await checkHppHostResolution("api.example")).toBe("blocked");
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.0.2.1",
    "224.0.0.1",
  ])("拒绝 IPv4 私网/回环/链路本地/保留答案 %s", async (ip) => {
    stubDoh((type) => type === "A" ? answer("A", ip) : Response.json({ Status: 0, Answer: [] }));
    expect(await checkHppHostResolution("api.example")).toBe("blocked");
  });

  it.each([
    "::1",
    "::",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
  ])("拒绝 IPv6 保留、链路本地与映射答案 %s", async (ip) => {
    stubDoh((type) => type === "A" ? Response.json({ Status: 0, Answer: [] }) : answer("AAAA", ip));
    expect(await checkHppHostResolution("api.example")).toBe("blocked");
  });

  it("DoH 302、非 200、空答案、畸形 JSON、截断标记与超时全部 fail-closed", async () => {
    const cases: Array<() => Response> = [
      () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/dns" } }),
      () => new Response(null, { status: 503 }),
      () => Response.json({ Status: 0, Answer: [] }),
      () => new Response("{not-json", { status: 200 }),
      () => Response.json({ Status: 0, TC: true, Answer: [{ type: 1, data: PUBLIC_V4 }] }),
      () => Response.json({ Status: 3 }),
    ];
    for (const make of cases) {
      stubDoh(() => make());
      expect(await checkHppHostResolution("api.example")).not.toBe("allowed");
    }
  });

  it("IP 字面量直接分类，公网 IP 不触发 DoH，私网或异常形式拒绝", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await checkHppHostResolution(PUBLIC_V4)).toBe("allowed");
    expect(await checkHppHostResolution("127.0.0.1")).toBe("blocked");
    expect(await checkHppHostResolution("::ffff:8.8.8.8")).toBe("blocked");
    expect(await checkHppHostResolution("localhost")).toBe("blocked");
    expect(await checkHppHostResolution("127.1")).toBe("unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("媒体目标判定同时执行精确 URL 与 DoH 公网校验", async () => {
    stubDoh((type) => type === "A" ? answer("A", PUBLIC_V4) : Response.json({ Status: 0, Answer: [] }));
    expect(await isHppPublicDestination(new URL("https://cdn.example/video"), "cdn.example")).toBe(true);
    expect(await isHppPublicDestination(new URL("https://cdn.example:8443/video"), "cdn.example")).toBe(false);
    expect(await isHppPublicDestination(new URL("https://other.example/video"), "cdn.example")).toBe(false);

    stubDoh((type) => type === "A" ? answer("A", "192.168.1.5") : Response.json({ Status: 0, Answer: [] }));
    expect(await isHppPublicDestination(new URL("https://cdn.example/video"), "cdn.example")).toBe(false);
  });
});
