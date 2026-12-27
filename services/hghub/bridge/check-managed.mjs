// Run after building this repository's Pages output. This is a loopback-only
// integration check. It builds and starts a temporary local HGhub service.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import pages from "../../../dist/pages/_worker.js";
import bridge from "./worker.mjs";

const runFile = promisify(execFile);
const serviceRoot = resolve(new URL("..", import.meta.url).pathname);
const localPort = 17896;
const localHost = "127.0.0.1";
const testHost = process.env.HGHUB_TEST_HOST;
assert.ok(testHost, "Set HGHUB_TEST_HOST to an absolute dev_host path");
const pluginCode = `export const meta={id:"managed-check.source",name:"Managed check",version:"1.0.0",protocol:1,mature:false};
export default ()=>({home:{getSections(){return {items:[{id:"managed-home",title:"Managed home",layout:"grid",items:[{id:"managed-media",title:"Managed media"}]}]};}},search:{search({query}){return {items:[{id:"managed-media",title:"Managed "+query}]};}},catalog:{getCategories(){return [];},list(){return {items:[]};}},media:{getDetail({id}){return {id,title:"Managed detail",description:"Managed fixture",playlists:[{id:"main",label:"Main",episodes:[{id:"ep",label:"Episode",index:1}]}]};},resolvePlayback(){return {streams:[{url:"https://other.example.com/test.mp4",format:"progressive"}]};}}});`;

let activeSession = "admin";
const sessionRows = {
  admin: { user_id: "managed-admin", csrf_token: "managed-admin-csrf", role: "admin" },
  user: { user_id: "managed-user", csrf_token: "managed-user-csrf", role: "user" },
};

function sessionRow(name) {
  const base = sessionRows[name];
  return {
    session_hash: `${name}-session-hash`,
    user_id: base.user_id,
    csrf_token: base.csrf_token,
    session_created_at: Date.now() - 1000,
    expires_at: Date.now() + 60 * 60 * 1000,
    user_agent: "managed-check",
    ip: "127.0.0.1",
    username: base.user_id,
    password_hash: "fixture",
    role: base.role,
    disabled: 0,
    user_created_at: Date.now() - 1000,
    user_updated_at: Date.now() - 1000,
    last_login_at: Date.now() - 1000,
  };
}

const DB = {
  prepare(sql) {
    const statement = {
      bind() { return this; },
      async first() {
        if (/FROM sessions/.test(sql)) return sessionRow(activeSession);
        if (/FROM privacy_grants/.test(sql)) return null;
        return null;
      },
      async run() { return { meta: { changes: 0 } }; },
    };
    return statement;
  },
};

function localVPC(token) {
  return {
    async fetch(url, init) {
      const target = new URL(String(url));
      assert.equal(target.protocol, "http:");
      assert.equal(target.hostname, "localhost");
      assert.equal(target.port, String(localPort));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${token}`);
      const expectedUser = new URL(String(url)).pathname === "/v1/manage"
        ? "managed-admin"
        : (activeSession === "admin" ? "managed-admin" : "managed-user");
      assert.equal(headers.get("x-mytv-user"), expectedUser);
      if (target.pathname === "/v1/resolve" && expectedUser === "managed-admin") {
        assert.equal(headers.get("x-mytv-observe"), "1");
      }
      if (target.pathname === "/v1/observe") {
        assert.equal(headers.get("x-mytv-admin"), "1");
        assert.equal(headers.get("x-mytv-observe"), "1");
      }
      return fetch(url, init);
    },
  };
}

function adminEnvironment(token, vpc) {
  return {
    DB,
    SIGNING_SECRET: "managed-check-signing-secret",
    HGHUB_BRIDGE: {
      fetch(url, init) {
        return bridge.fetch(new Request(url, init), { HGHUB_TOKEN: token, HGHUB_VPC: vpc });
      },
    },
  };
}

function requestHeaders(session, csrf, extra = {}) {
  return {
    "content-type": "application/json",
    cookie: `mytv_session=${session}`,
    "x-csrf-token": csrf,
    origin: "https://mytv.invalid",
    ...extra,
  };
}

async function pagesJSON(env, path, body, session = "admin", extra = {}) {
  activeSession = session;
  const csrf = sessionRows[session].csrf_token;
  const response = await pages.fetch(new Request(`https://mytv.invalid${path}`, {
    method: "POST",
    headers: requestHeaders(session, csrf, extra),
    body: JSON.stringify(body),
  }), env);
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${path} returned non-JSON ${response.status}`); }
  return { response, data };
}

async function portInUse(port) {
  return new Promise((resolvePort) => {
    const socket = net.createConnection({ host: localHost, port });
    const finish = (value) => {
      socket.destroy();
      resolvePort(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForService(token, child) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("local HGhub service exited before readiness");
    try {
      const response = await fetch(`http://${localHost}:${localPort}/v1/health`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-mytv-user": "managed-admin",
        },
        body: "{}",
      });
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("local HGhub service did not become ready");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function pluginById(data, id) {
  assert.ok(Array.isArray(data.plugins));
  return data.plugins.find((plugin) => plugin.id === id);
}

const tempRoot = await mkdtemp(join(tmpdir(), "mytv-managed-check-"));
const stateRoot = join(tempRoot, "state");
const binary = join(tempRoot, "hghub");
await mkdir(stateRoot, { recursive: true, mode: 0o700 });

let child;
try {
  if (await portInUse(localPort)) {
    throw new Error(`loopback port ${localPort} is already in use`);
  }

  await runFile("go", ["build", "-o", binary, "."], { cwd: serviceRoot, maxBuffer: 1024 * 1024 });
  const token = randomBytes(32).toString("base64url");
  child = spawn(binary, [testHost, join(serviceRoot, "registry.example.json")], {
    cwd: serviceRoot,
    env: { ...process.env, HGHUB_STATE_DIR: stateRoot, HGHUB_TOKEN: token },
    stdio: ["ignore", "ignore", "ignore"],
  });
  await waitForService(token, child);

  const vpc = localVPC(token);
  const env = adminEnvironment(token, vpc);

  const nonAdmin = await pagesJSON(env, "/api/admin/hghub", { action: "list" }, "user");
  assert.equal(nonAdmin.response.status, 403);
  const privateWithoutPin = await pagesJSON(env, "/api/admin/hghub", { action: "list", space: "private" });
  assert.equal(privateWithoutPin.response.status, 403);

  const initial = await pagesJSON(env, "/api/admin/hghub", { action: "list" });
  assert.equal(initial.response.status, 200);
  assert.equal(pluginById(initial.data, "managed-check.source"), undefined);

  const digest = sha256(pluginCode);
  const preview = await pagesJSON(env, "/api/admin/hghub", { action: "preview", code: pluginCode });
  assert.equal(preview.response.status, 200);
  assert.deepEqual(preview.data, {
    id: "managed-check.source",
    name: "Managed check",
    version: "1.0.0",
    mature: false,
    sha256: digest,
  });

  const install = await pagesJSON(env, "/api/admin/hghub", {
    action: "install",
    id: "managed-check.source",
    code: pluginCode,
    sha256: digest,
    rating: "normal",
    mediaHosts: ["media.example.com"],
    segmentHosts: ["segments.example.com"],
    revision: "",
  });
  assert.deepEqual(install.data, { ok: true });

  let listed = await pagesJSON(env, "/api/admin/hghub", { action: "list" });
  assert.equal(listed.response.status, 200, JSON.stringify(listed.data));
  let plugin = pluginById(listed.data, "managed-check.source");
  assert.ok(plugin);
  assert.equal(plugin.enabled, false);
  assert.deepEqual(plugin.segmentHosts,["segments.example.com"]);
  assert.equal(plugin.private, false);
  assert.equal(plugin.canRollback, false);
  assert.equal(plugin.revision.length > 0, true);
  const revisionBeforeEnable = plugin.revision;

  const enable = await pagesJSON(env, "/api/admin/hghub", {
    action: "enable", id: plugin.id, revision: revisionBeforeEnable,
  });
  assert.deepEqual(enable.data, { ok: true });

  listed = await pagesJSON(env, "/api/admin/hghub", { action: "list" });
  plugin = pluginById(listed.data, "managed-check.source");
  assert.ok(plugin?.enabled);
  const revisionAfterEnable = plugin.revision;

  const diagnosis = await pagesJSON(env, "/api/admin/hghub/health", {id:plugin.id,revision:plugin.revision});
  assert.equal(diagnosis.response.status,200, JSON.stringify(diagnosis.data));
  assert.equal(diagnosis.data.code,"host_not_allowed");
  assert.equal(diagnosis.data.stage,"resolve");
  assert.deepEqual(diagnosis.data.candidates,["other.example.com"]);
  assert.ok(!JSON.stringify(diagnosis.data).includes("test.mp4"));
  console.log("PASS diagnostic: home -> detail -> resolve -> candidate only");

  const providers = await pagesJSON(env, "/api/hghub/providers", {}, "user", { "x-mytv-catalog": "2" });
  assert.equal(providers.response.status, 200);
  assert.ok(providers.data.providers.some((entry) => entry.id === "managed-check.source"));

  const search = await pagesJSON(env, "/api/hghub/search", {
    provider: "managed-check.source", query: "needle",
  }, "user", { "x-mytv-catalog": "2" });
  assert.equal(search.response.status, 200);
  assert.equal(search.data.items.length, 1);
  assert.equal(search.data.items[0].title, "Managed needle");
  const mediaId = search.data.items[0].id;

  const detail = await pagesJSON(env, "/api/hghub/detail", {
    provider: "managed-check.source", id: mediaId,
  }, "user", { "x-mytv-catalog": "2" });
  assert.equal(detail.response.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.id, mediaId);
  assert.equal(detail.data.title, "Managed detail");

  const cacheAdmin = async body => {
    const r = await pagesJSON(env, "/api/admin/hghub", body);
    assert.equal(r.response.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const before = await cacheAdmin({action:"cacheStats"});
  assert.ok(before.enabled && before.entries >= 2, JSON.stringify(before));
  const sameSearch = await pagesJSON(env, "/api/hghub/search", { provider:"managed-check.source",query:"needle" }, "user");
  assert.equal(sameSearch.data.items[0].title, "Managed needle");
  const after = await cacheAdmin({action:"cacheStats"});
  assert.ok(after.hits > before.hits);
  const fresh = await pagesJSON(env, "/api/hghub/detail", {provider:"managed-check.source",id:mediaId}, "user", {"x-mytv-refresh":"1"});
  assert.equal(fresh.data.title,"Managed detail");
  assert.ok((await cacheAdmin({action:"cacheStats"})).refreshes > after.refreshes);
  const settings = await cacheAdmin({action:"cacheConfig",enabled:true,diskMB:64,memoryMB:4,coverHours:48,homeHours:4,detailMinutes:45,searchHours:8});
  assert.equal(settings.coverHours,48);
  assert.equal(settings.searchHours,8);
  assert.equal(settings.homeHours,4);
  assert.equal(settings.detailMinutes,45);
  const cleared = await cacheAdmin({action:"cacheClear",id:"managed-check.source"});
  assert.equal(cleared.entries,0);
  console.log("PASS metadata hit, manual refresh, configuration and provider clear");
  const emptyLibrary = await pagesJSON(env, "/api/hghub/library", { action: "list" }, "user");
  assert.equal(emptyLibrary.response.status, 200, JSON.stringify(emptyLibrary.data));
  assert.deepEqual(emptyLibrary.data.items, []);

  const save = await pagesJSON(env, "/api/hghub/library", {
    action: "save", provider: "managed-check.source", id: detail.data.id, tracking: false,
  }, "user");
  assert.equal(save.response.status, 200, JSON.stringify(save.data));
  assert.equal(save.data.items.length, 1);
  const libraryKey = save.data.items[0].key;
  assert.match(libraryKey, /^[a-f0-9]{64}$/);
  assert.equal(save.data.items[0].tracking, false);

  const tracked = await pagesJSON(env, "/api/hghub/library", {
    action: "track", key: libraryKey, tracking: true,
  }, "user");
  assert.equal(tracked.response.status, 200, JSON.stringify(tracked.data));
  assert.equal(tracked.data.items[0].tracking, true);

  const matchedDetail = await pagesJSON(env, "/api/hghub/detail", {
    provider: "managed-check.source", id: mediaId,
  }, "user", { "x-mytv-catalog": "2" });
  assert.equal(matchedDetail.response.status, 200, JSON.stringify(matchedDetail.data));
  assert.equal(matchedDetail.data.libraryKey, libraryKey);

  const reopened = await pagesJSON(env, "/api/hghub/reopen", { key: libraryKey }, "user");
  assert.equal(reopened.response.status, 200, JSON.stringify(reopened.data));
  assert.notEqual(reopened.data.id, detail.data.id);
  assert.equal(reopened.data.provider, "managed-check.source");
  assert.equal(reopened.data.libraryKey, libraryKey);

  const adminSearch = await pagesJSON(env, "/api/hghub/search", {
    provider: "managed-check.source", query: "approval",
  }, "admin");
  assert.equal(adminSearch.response.status, 200, JSON.stringify(adminSearch.data));
  const adminDetail = await pagesJSON(env, "/api/hghub/detail", {
    provider: "managed-check.source", id: adminSearch.data.items[0].id,
  }, "admin");
  assert.equal(adminDetail.response.status, 200, JSON.stringify(adminDetail.data));
  const entryFailure = await pagesJSON(env, "/api/hghub/resolve", {
    provider: "managed-check.source",
    mediaId: adminDetail.data.id,
    playlistId: adminDetail.data.playlists[0].id,
    episodeId: adminDetail.data.playlists[0].episodes[0].id,
  }, "admin");
  assert.equal(entryFailure.response.status, 422, JSON.stringify(entryFailure.data));
  const candidate = entryFailure.data.error.details;
  assert.deepEqual(Object.keys(candidate).sort(), ["candidateTicket", "host", "kind"]);
  assert.match(candidate.candidateTicket, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(candidate.host, "other.example.com");
  assert.equal(candidate.kind, "entry");

  const rawWrongKind = await vpc.fetch(`http://localhost:${localPort}/v1/manage`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mytv-user": "managed-admin",
      "x-mytv-admin": "1",
    },
    body: JSON.stringify({ action: "approveCandidate", candidateTicket: candidate.candidateTicket, kind: "segment" }),
  });
  assert.equal(rawWrongKind.status, 409);
  assert.deepEqual(await rawWrongKind.json(), { error: { code: "candidate_unavailable", message: "来源暂不可用" } });

  const wrongKind = await pagesJSON(env, "/api/admin/hghub", {
    action: "approveCandidate", candidateTicket: candidate.candidateTicket, kind: "segment",
  }, "admin");
  assert.equal(wrongKind.response.status, 409);
  assert.deepEqual(wrongKind.data, { error: { code: "hghub_admin_conflict", message: "插件版本已变化，请刷新后重试" } });

  const rawHost = await vpc.fetch(`http://localhost:${localPort}/v1/manage`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-mytv-user": "managed-admin",
      "x-mytv-admin": "1",
    },
    body: JSON.stringify({ action: "approveCandidate", candidateTicket: candidate.candidateTicket, kind: "entry", host: "attacker.example" }),
  });
  assert.equal(rawHost.status, 400);
  assert.deepEqual(await rawHost.json(), { error: { code: "invalid_body", message: "来源暂不可用" } });

  // Go's successful approval response is {ok, kind, host}. Stub only that
  // response here because the real approval verifier performs public DNS/TLS.
  const approvalVPC = {
    async fetch(url, init) {
      const requestBody = JSON.parse(new TextDecoder().decode(init.body));
      if (new URL(String(url)).pathname === "/v1/manage" && requestBody.action === "approveCandidate") {
        assert.equal(new Headers(init.headers).get("x-mytv-admin"), "1");
        assert.equal(Object.hasOwn(requestBody, "host"), false);
        return Response.json({ ok: true, kind: "entry", host: candidate.host });
      }
      return vpc.fetch(url, init);
    },
  };
  const approved = await pagesJSON(adminEnvironment(token, approvalVPC), "/api/admin/hghub", {
    action: "approveCandidate", candidateTicket: candidate.candidateTicket, kind: "entry",
  }, "admin");
  assert.equal(approved.response.status, 200, JSON.stringify(approved.data));
  assert.deepEqual(approved.data, { ok: true, kind: "entry", host: candidate.host });

  const nonAdminObserve = await pagesJSON(env, "/api/hghub/observe", {
    ticket: "fake_observation_handle", host: "segments.example.com",
  }, "user");
  assert.equal(nonAdminObserve.response.status, 403);
  const adminObserve = await pagesJSON(env, "/api/hghub/observe", {
    ticket: "fake_observation_handle", host: "segments.example.com",
  }, "admin");
  assert.equal(adminObserve.response.status, 400);
  assert.equal(adminObserve.data.error.code, "hghub_expired");

  const disable = await pagesJSON(env, "/api/admin/hghub", {
    action: "disable", id: plugin.id, revision: revisionAfterEnable,
  });
  assert.deepEqual(disable.data, { ok: true });

  const disabledReopen = await pagesJSON(env, "/api/hghub/reopen", { key: libraryKey }, "user");
  assert.equal(disabledReopen.response.status, 502);
  assert.equal(disabledReopen.data.error.code, "hghub_unavailable");

  const remove = await pagesJSON(env, "/api/hghub/library", { action: "remove", key: libraryKey }, "user");
  assert.equal(remove.response.status, 200, JSON.stringify(remove.data));
  assert.deepEqual(remove.data.items, []);

  const hidden = await pagesJSON(env, "/api/hghub/providers", {}, "user", { "x-mytv-catalog": "2" });
  assert.equal(hidden.response.status, 200);
  assert.equal(hidden.data.providers.some((entry) => entry.id === "managed-check.source"), false);

  console.log("PASS managed catalog, saved library, candidate headers, approval shapes, disable and removal");
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
  await rm(tempRoot, { recursive: true, force: true });
}
