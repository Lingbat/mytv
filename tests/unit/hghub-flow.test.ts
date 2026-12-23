import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../../src/worker/env";
import { sha256Hex } from "../../src/worker/lib/crypto";

import worker from "../../src/worker/index";

const SESSION_TOKEN = "flow-session-token";
const CSRF_TOKEN = "flow-csrf-token";
const USER_ID = "flow-user";
const HANDLES = {
  media: "media_handle_00001",
  playlist: "playlist_handle_0001",
  episode: "episode_handle_00001",
};

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async <T>(column?: string): Promise<T | null> => {
        const row = this.database.prepare(sql).get(...(args as never[])) as Record<string, unknown> | undefined;
        return row ? (column ? row[column] : row) as T : null;
      },
      all: async <T>() => ({ results: this.database.prepare(sql).all(...(args as never[])) as T[], success: true, meta: {} }),
      run: async () => {
        const result = this.database.prepare(sql).run(...(args as never[]));
        return { success: true, results: [], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      },
    };
    return statement;
  }
}

let database: DatabaseSync;
let env: Env;
let fetchMock: ReturnType<typeof vi.fn>;
let lastResolveHost = "media.example";

function responseJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeFetch(privateDns = false) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "cloudflare-dns.com") {
      const host = url.searchParams.get("name");
      const type = url.searchParams.get("type");
      if (type === "AAAA") return responseJson({ Status: 0, Answer: [] });
      const address = privateDns && host === lastResolveHost ? "10.24.0.8" : "93.184.216.34";
      return responseJson({ Status: 0, Answer: [{ type: 1, data: address }] });
    }
    if (url.origin !== "https://service.example" || init?.redirect !== "manual") {
      throw new Error(`Unexpected network destination: ${url.origin}`);
    }
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer integration-test-token");
    expect(new Headers(init.headers).get("x-mytv-user")).toBe(USER_ID);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    switch (url.pathname) {
      case "/v1/providers": return responseJson({ providers: [{ id: "demo", name: "Demo", version: "1.0" }] });
      case "/v1/home":
        expect(body).toEqual({ provider: "demo" });
        return responseJson({ items: [{ id: HANDLES.media, title: "Sample film" }] });
      case "/v1/detail":
        expect(body).toEqual({ provider: "demo", id: HANDLES.media });
        return responseJson({ id: HANDLES.media, title: "Sample film", description: "", playlists: [
          { id: HANDLES.playlist, label: "", episodes: [{ id: HANDLES.episode, label: "Episode 1" }] },
        ] });
      case "/v1/resolve":
        expect(body).toEqual({ provider: "demo", mediaId: HANDLES.media, playlistId: HANDLES.playlist, episodeId: HANDLES.episode, reason: "play" });
        return responseJson({ mode: "direct", url: `https://${lastResolveHost}/movie.m3u8`, format: "hls" });
      default: throw new Error(`Unexpected service path: ${url.pathname}`);
    }
  });
}

async function call(path: string, body: unknown, csrf: string | null = CSRF_TOKEN): Promise<Response> {
  const headers = new Headers({ cookie: `mytv_session=${SESSION_TOKEN}`, "content-type": "application/json" });
  if (csrf !== null) headers.set("x-csrf-token", csrf);
  return worker.fetch(new Request(`https://mytv.test${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
  }), env);
}

beforeEach(async () => {
  database = new DatabaseSync(":memory:");
  database.exec(readFileSync("migrations/0001_init.sql", "utf8"));
  database.prepare(`INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at)
    VALUES (?, 'flow_user', 'hash', 'user', 0, 1, 1)`).run(USER_ID);
  database.prepare(`INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)`).run(await sha256Hex(SESSION_TOKEN), USER_ID, CSRF_TOKEN, Date.now(), Date.now() + 600_000);
  env = {
    DB: new SqliteD1(database) as unknown as D1Database,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    HGHUB_URL: "https://service.example",
    HGHUB_TOKEN: "integration-test-token",
  };
  lastResolveHost = "media.example";
  fetchMock = makeFetch();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  database.close();
});

describe("real Worker HGhub flow", () => {
  it("enforces session and CSRF before making any upstream or DNS request", async () => {
    const unauthenticated = await worker.fetch(new Request("https://mytv.test/api/hghub/providers", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }), env);
    expect(unauthenticated.status).toBe(401);
    expect((await call("/api/hghub/providers", {}, "wrong-csrf")).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runs providers → home → detail → resolve through the real router and session", async () => {
    const providers = await call("/api/hghub/providers", {});
    expect(providers.status).toBe(200);
    expect(await providers.json()).toEqual({ providers: [{ id: "demo", name: "Demo", version: "1.0" }] });

    const home = await call("/api/hghub/home", { provider: "demo" });
    expect(await home.json()).toEqual({ items: [{ id: HANDLES.media, title: "Sample film" }] });

    const detail = await call("/api/hghub/detail", { provider: "demo", id: HANDLES.media });
    expect(await detail.json()).toEqual({ id: HANDLES.media, title: "Sample film", description: "", playlists: [
      { id: HANDLES.playlist, label: "", episodes: [{ id: HANDLES.episode, label: "Episode 1" }] },
    ] });

    const resolved = await call("/api/hghub/resolve", {
      provider: "demo", mediaId: HANDLES.media, playlistId: HANDLES.playlist, episodeId: HANDLES.episode,
    });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ mode: "direct", url: "https://media.example/movie.m3u8", format: "hls" });
    expect(fetchMock.mock.calls.filter(([input]) => String(input).startsWith("https://service.example/"))).toHaveLength(4);
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("cloudflare-dns.com"))).toHaveLength(2);
  });

  it("rejects a playback host whose mocked DNS answer is private", async () => {
    lastResolveHost = "private.example";
    fetchMock = makeFetch(true);
    vi.stubGlobal("fetch", fetchMock);
    const response = await call("/api/hghub/resolve", {
      provider: "demo", mediaId: HANDLES.media, playlistId: HANDLES.playlist, episodeId: HANDLES.episode,
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "hghub_invalid_response" } });
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("cloudflare-dns.com"))).toHaveLength(2);
  });
});
