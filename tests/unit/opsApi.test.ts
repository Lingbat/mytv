import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { adminUsersRoutes } from "../../src/worker/routes/admin-users";
import type { Env } from "../../src/worker/env";

const session = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({
    user: { id: "admin", role: "admin" },
    session: { csrf_token: "csrf" },
    sessionHash: "session",
  })),
  requireCsrf: vi.fn(async () => {}),
  revokeUserSessions: vi.fn(async () => {}),
}));
vi.mock("../../src/worker/lib/session", () => session);

class SqliteD1 {
  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => {
        args = values;
        return statement;
      },
      all: async <T>() => ({ results: this.db.prepare(sql).all(...(args as never[])) as T[] }),
      first: async <T>() => {
        const row = this.db.prepare(sql).get(...(args as never[]));
        return (row ?? null) as T | null;
      },
      run: async () => ({ meta: this.db.prepare(sql).run(...(args as never[])) }),
    };
    return statement;
  }
}

let db: DatabaseSync;
let env: Env;

function insertAudit(
  id: string,
  actorId: string | null,
  action: string,
  createdAt: number,
  targetType: string | null = null,
  targetId: string | null = null,
  detail: string | null = null,
): void {
  db.prepare(
    `INSERT INTO audit_log (id, actor_id, action, target_type, target_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, actorId, action, targetType, targetId, detail, createdAt);
}

async function getAudit(query = ""): Promise<Response> {
  const path = "/api/admin/audit";
  const response = await adminUsersRoutes(
    new Request(`https://mytv.test${path}${query}`, { method: "GET" }),
    env,
    path,
  );
  if (!response) throw new Error("admin audit route did not match");
  return response;
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      role TEXT NOT NULL
    );
    CREATE TABLE audit_log (
      id TEXT PRIMARY KEY,
      actor_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      detail TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  db.prepare("INSERT INTO users VALUES (?, ?, ?)").run("admin", "operator", "admin");
  db.prepare("INSERT INTO users VALUES (?, ?, ?)").run("user-a", "viewer", "user");
  db.prepare("INSERT INTO users VALUES (?, ?, ?)").run("user-b", "target-person", "user");
  insertAudit("a1", "admin", "settings.update", 100_250, "settings", null, '{"note":"safe fixture"}');
  insertAudit("a2", "admin", "user.role", 101_000, "user", "user-b");
  insertAudit("a3", "user-a", "auth.logout", 101_999, "user", "user-a");
  insertAudit("a4", "admin", "playback.live", 102_000, "playback", "lease-a");
  insertAudit("a5", "admin", "auth.login", 103_000, "user", "admin");
  insertAudit("a6", "user-a", "auth.setup", 104_000, "user", "user-a");
  insertAudit("a7", "user-a", "playback.vod", 105_000, "playback", "lease-b");
  insertAudit("a8", "user-a", "playback.hpp", 106_000, "playback", "lease-c");
  insertAudit("a9", "user-a", "playback.hghub", 107_000, "playback", "lease-d");
  env = { DB: new SqliteD1(db) as unknown as D1Database } as unknown as Env;
  session.requireAdmin.mockClear();
});

afterEach(() => db.close());

describe("GET /api/admin/audit", () => {
  it("keeps the entries contract, parsed detail, and reports whether another page exists", async () => {
    const response = await getAudit("?limit=2");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      entries: [
        expect.objectContaining({ id: "a9", actorId: "user-a", actorName: "viewer", action: "playback.hghub", createdAt: 107_000 }),
        expect.objectContaining({ id: "a8", actorId: "user-a", actorName: "viewer", action: "playback.hpp", createdAt: 106_000 }),
      ],
      hasMore: true,
    });
    const firstPage = await getAudit("?limit=2&offset=2");
    expect(await firstPage.json()).toMatchObject({
      entries: [expect.objectContaining({ id: "a7" }), expect.objectContaining({ id: "a6" })],
      hasMore: true,
    });
    expect(session.requireAdmin).toHaveBeenCalledTimes(2);
  });

  it("filters users, target users, and action text without matching detail text", async () => {
    expect(await (await getAudit("?q=点播开始播放")).json()).toMatchObject({entries:[expect.objectContaining({id:"a7"})]});
    expect(await (await getAudit("?q=viewer")).json()).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ id: "a3" }), expect.objectContaining({ id: "a9" })]),
    });
    expect(await (await getAudit("?q=target-person")).json()).toMatchObject({ entries: [expect.objectContaining({ id: "a2" })] });
    expect(await (await getAudit("?q=settings.update")).json()).toMatchObject({ entries: [expect.objectContaining({ id: "a1" })] });
    expect(await (await getAudit("?q=safe%20fixture")).json()).toMatchObject({ entries: [], hasMore: false });
    expect(await (await getAudit("?q=settings.update")).json()).toMatchObject({
      entries: [expect.objectContaining({ detail: { note: "safe fixture" } })],
    });
  });

  it("filters admin, user, and playback categories", async () => {
    expect(await (await getAudit("?category=admin")).json()).toMatchObject({
      entries: [expect.objectContaining({ id: "a6" }), expect.objectContaining({ id: "a2" }), expect.objectContaining({ id: "a1" })],
      hasMore: false,
    });
    expect(await (await getAudit("?category=user")).json()).toMatchObject({
      entries: [expect.objectContaining({ id: "a5" }), expect.objectContaining({ id: "a3" })],
      hasMore: false,
    });
    expect(await (await getAudit("?category=playback")).json()).toMatchObject({
      entries: [
        expect.objectContaining({ id: "a9", action: "playback.hghub" }),
        expect.objectContaining({ id: "a8", action: "playback.hpp" }),
        expect.objectContaining({ id: "a7", action: "playback.vod" }),
        expect.objectContaining({ id: "a4", action: "playback.live" }),
      ],
      hasMore: false,
    });
  });

  it("uses inclusive Unix-second bounds and applies offset and limit", async () => {
    const response = await getAudit("?from=100&to=101&offset=1&limit=1");
    expect(await response.json()).toEqual({
      entries: [expect.objectContaining({ id: "a2", createdAt: 101_000 })],
      hasMore: true,
    });
    const last = await getAudit("?from=100&to=101&offset=2&limit=1");
    expect(await last.json()).toMatchObject({ entries: [expect.objectContaining({ id: "a1" })], hasMore: false });
  });

  it("rejects invalid filters and caps the page size", async () => {
    for (const query of [
      "?category=unknown",
      "?from=-1",
      "?to=1.5",
      "?from=2&to=1",
      "?offset=-1",
      "?limit=nope",
      `?q=${"x".repeat(121)}`,
    ]) {
      await expect(getAudit(query)).rejects.toMatchObject({ status: 400 });
    }
    const response = await getAudit("?limit=999");
    expect(((await response.json()) as { entries: unknown[] }).entries).toHaveLength(9);
  });
});
