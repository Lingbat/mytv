import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "./worker.mjs";

const WINDOW = "w-0123456789ab";
const TOKEN = "node-test-token-value-with-at-least-32-characters";
const USER = "synthetic-user";
const SECRET = "CANARY_SECRET";

function assertExactShape(event, layer = "hghub_bridge") {
  assert.deepEqual(Object.keys(event), [
    "schema",
    "window",
    "layer",
    "kind",
    "requests",
    "bytes",
    "blocked",
  ]);
  assert.equal(event.schema, "mytv.egress.v1");
  assert.equal(event.window, WINDOW);
  assert.equal(event.layer, layer);
  assert.ok(["media", "control", "unknown"].includes(event.kind));
  assert.ok(Number.isSafeInteger(event.requests) && event.requests >= 0);
  assert.ok(Number.isSafeInteger(event.blocked) && event.blocked >= 0);
  assert.ok(event.bytes === null || (Number.isSafeInteger(event.bytes) && event.bytes >= 0));
}

function assertNoLeak(line) {
  assert.doesNotMatch(line, /hghub\.internal|localhost|CANARY|synthetic-user|node-test-token|Bearer|https?:\/\//i);
}

function parseEvents(lines) {
  return lines.map((line) => {
    assert.ok(!line.includes("\n"));
    return JSON.parse(line);
  });
}

function request({
  url = "https://hghub.internal/v1/health",
  method = "POST",
  body = "{}",
  headers = {},
} = {}) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json", "x-mytv-user": USER, ...headers },
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

function envWith(fetch, window = WINDOW) {
  return {
    HGHUB_TOKEN: TOKEN,
    HGHUB_VPC: { fetch },
    ...(window === null ? {} : { MYTV_EGRESS_WINDOW: window }),
  };
}

function jsonResponse(body, status = 200, contentType = "application/json; charset=utf-8") {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": contentType } });
}

async function captureLogs(fn) {
  const previous = console.log;
  const lines = [];
  console.log = (...args) => {
    assert.equal(args.length, 1);
    assert.equal(typeof args[0], "string");
    lines.push(String(args[0]));
  };
  try {
    return await fn(lines);
  } finally {
    console.log = previous;
  }
}

test("HGhub Bridge egress telemetry is silent when window is absent or invalid", async () => {
  await captureLogs(async (lines) => {
    for (const window of [null, "", "bad", "w-123", "W-0123456789ab", ` ${WINDOW}`]) {
      const env = envWith(async () => jsonResponse({ ok: true }), window);
      const response = await handleRequest(request(), env);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(lines.length, 0, `window=${String(window)}`);
    }
  });
});

test("HGhub Bridge counts normal control responses once and redacts all labels", async () => {
  await captureLogs(async (lines) => {
    const upstreamBody = JSON.stringify({ ok: true, note: SECRET, text: "控制✓" });
    const env = envWith(async () => new Response(upstreamBody, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "x-upstream": SECRET },
    }));
    const response = await handleRequest(
      request({
        url: "https://hghub.internal/v1/search",
        body: JSON.stringify({ provider: SECRET, query: SECRET }),
        headers: { authorization: "Bearer CANARY", cookie: "CANARY=CANARY" },
      }),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), upstreamBody);
    const events = parseEvents(lines);
    assert.equal(events.length, 1);
    assertExactShape(events[0]);
    assert.deepEqual(
      {
        kind: events[0].kind,
        requests: events[0].requests,
        bytes: events[0].bytes,
        blocked: events[0].blocked,
      },
      { kind: "control", requests: 1, bytes: Buffer.byteLength(upstreamBody), blocked: 0 },
    );
    assertNoLeak(lines[0]);
  });
});

test("HGhub Bridge does not classify upstream 4xx responses as pre-egress blocks", async () => {
  await captureLogs(async (lines) => {
    for (const [status, code] of [[404, "not_found"], [401, "unauthorized"], [502, "bad_gateway"]]) {
      lines.length = 0;
      const upstreamBody = JSON.stringify({ error: { code, message: SECRET } });
      const env = envWith(async () => new Response(upstreamBody, {
        status,
        headers: { "content-type": "application/json" },
      }));
      const response = await handleRequest(request(), env);
      assert.equal(response.status, status);
      assert.equal(await response.text(), upstreamBody);
      const events = parseEvents(lines);
      assert.equal(events.length, 1);
      assertExactShape(events[0]);
      assert.deepEqual(
        {
          kind: events[0].kind,
          requests: events[0].requests,
          bytes: events[0].bytes,
          blocked: events[0].blocked,
        },
        { kind: "control", requests: 1, bytes: Buffer.byteLength(upstreamBody), blocked: 0 },
      );
    }

    lines.length = 0;
    const env500 = envWith(async () => new Response(`server-CANARY`, {
      status: 500,
      headers: { "content-type": "application/json" },
    }));
    const failed = await handleRequest(request(), env500);
    assert.equal(failed.status, 502);
    await failed.text();
    const events = parseEvents(lines);
    assert.equal(events.length, 1);
    assertExactShape(events[0]);
    assert.deepEqual(
      {
        kind: events[0].kind,
        requests: events[0].requests,
        bytes: events[0].bytes,
        blocked: events[0].blocked,
      },
      { kind: "control", requests: 1, bytes: null, blocked: 0 },
    );
  });
});

test("HGhub Bridge records bytes=null on throws, timeouts, redirects and unread rejected responses", async () => {
  await captureLogs(async (lines) => {
    const cases = [
      {
        name: "throw",
        upstream: async () => { throw new Error(`${TOKEN} CANARY`); },
        expectedStatus: 502,
        expectedCode: "upstream_unavailable",
      },
      {
        name: "timeout",
        upstream: async () => { throw Object.assign(new Error("CANARY timeout"), { name: "TimeoutError" }); },
        expectedStatus: 504,
        expectedCode: "upstream_timeout",
      },
      {
        name: "redirect",
        upstream: async () => new Response("redirect-body-CANARY", {
          status: 302,
          headers: { location: "https://blocked.example/CANARY" },
        }),
        expectedStatus: 502,
        expectedCode: "upstream_redirect",
      },
      {
        name: "html",
        upstream: async () => new Response("<html>CANARY</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
        expectedStatus: 502,
        expectedCode: "upstream_invalid_response",
      },
    ];
    for (const item of cases) {
      lines.length = 0;
      const response = await handleRequest(request(), envWith(item.upstream));
      assert.equal(response.status, item.expectedStatus, item.name);
      const body = await response.json();
      assert.equal(body.error.code, item.expectedCode, item.name);
      const events = parseEvents(lines);
      assert.equal(events.length, 1, item.name);
      assertExactShape(events[0]);
      assert.deepEqual(
        {
          kind: events[0].kind,
          requests: events[0].requests,
          bytes: events[0].bytes,
          blocked: events[0].blocked,
        },
        { kind: "control", requests: 1, bytes: null, blocked: 0 },
        item.name,
      );
      assertNoLeak(lines[0]);
    }

    lines.length = 0;
    const media = await handleRequest(request(), envWith(async () => new Response("media-CANARY", {
      status: 200,
      headers: { "content-type": "video/mp4" },
    })));
    assert.equal(media.status, 502);
    await media.text();
    const mediaEvents = parseEvents(lines);
    assert.equal(mediaEvents.length, 1);
    assertExactShape(mediaEvents[0]);
    assert.deepEqual(
      {
        kind: mediaEvents[0].kind,
        requests: mediaEvents[0].requests,
        bytes: mediaEvents[0].bytes,
        blocked: mediaEvents[0].blocked,
      },
      { kind: "media", requests: 1, bytes: null, blocked: 0 },
    );
  });
});

test("HGhub Bridge counts fully read invalid JSON bytes once", async () => {
  await captureLogs(async (lines) => {
    const invalidBody = "<html>not-json-CANARY</html>";
    const response = await handleRequest(
      request(),
      envWith(async () => new Response(invalidBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    );
    assert.equal(response.status, 502);
    await response.text();
    const events = parseEvents(lines);
    assert.equal(events.length, 1);
    assertExactShape(events[0]);
    assert.deepEqual(
      {
        kind: events[0].kind,
        requests: events[0].requests,
        bytes: events[0].bytes,
        blocked: events[0].blocked,
      },
      { kind: "control", requests: 1, bytes: Buffer.byteLength(invalidBody), blocked: 0 },
    );
  });
});

test("HGhub Bridge records validation and route probes as blocked before upstream egress", async () => {
  await captureLogs(async (lines) => {
    let calls = 0;
    const env = envWith(async () => {
      calls += 1;
      return jsonResponse({ ok: true });
    });

    const unknown = await handleRequest(request({ url: "https://hghub.internal/v1/arbitrary" }), env);
    assert.equal(unknown.status, 404);
    await unknown.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["unknown", 0, 0, 1],
    ]);

    lines.length = 0;
    const trap = await handleRequest(request({ url: "https://hghub.internal/p/trap.mp4" }), env);
    assert.equal(trap.status, 404);
    await trap.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["media", 0, 0, 1],
    ]);

    lines.length = 0;
    const missingUser = await handleRequest(request({ headers: { "x-mytv-user": "bad/user" } }), env);
    assert.equal(missingUser.status, 401);
    await missingUser.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["control", 0, 0, 1],
    ]);

    lines.length = 0;
    const wrongHost = await handleRequest(request({ url: "https://example.com/v1/health" }), env);
    assert.equal(wrongHost.status, 404);
    await wrongHost.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["control", 0, 0, 1],
    ]);

    lines.length = 0;
    const wrongMethod = await handleRequest(request({ method: "GET" }), env);
    assert.equal(wrongMethod.status, 404);
    await wrongMethod.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["control", 0, 0, 1],
    ]);

    lines.length = 0;
    const missingConfig = await handleRequest(
      request(),
      { MYTV_EGRESS_WINDOW: WINDOW },
    );
    assert.equal(missingConfig.status, 503);
    await missingConfig.text();
    assert.deepEqual(parseEvents(lines).map((e) => [e.kind, e.requests, e.bytes, e.blocked]), [
      ["control", 0, 0, 1],
    ]);

    assert.equal(calls, 0);
    for (const line of lines) assertNoLeak(line);
  });
});
