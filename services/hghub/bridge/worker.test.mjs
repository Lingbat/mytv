import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "./worker.mjs";

const token = "node-test-token-value-with-at-least-32-characters";
const user = "alice.1";
const payload = JSON.stringify({ provider: "demo.source" });

function request({
  url = "https://hghub.internal/v1/health",
  method = "POST",
  body = "{}",
  headers = {},
} = {}) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json", "x-mytv-user": user, ...headers },
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

function envWith(fetch, configuredToken = token) {
  return {
    HGHUB_TOKEN: configuredToken,
    HGHUB_VPC: { fetch },
  };
}

async function json(response) {
  return response.json();
}

test("forwards only allowlisted POST JSON to fixed localhost with narrow headers", async () => {
  let observed;
  const response = await handleRequest(
    request({
      url: "https://hghub.internal/v1/search",
      body: payload,
      headers: {
        authorization: "Bearer browser-secret",
        cookie: "browser-cookie",
        "x-extra-secret": "must-not-forward",
      },
    }),
    envWith(async (url, init) => {
      observed = { url, init };
      return Response.json({ items: [{ id: "opaque-handle-123456", title: "Fixture" }] }, {
        headers: { "x-upstream-secret": "must-not-forward", "set-cookie": "private=1" },
      });
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { items: [{ id: "opaque-handle-123456", title: "Fixture" }] });
  assert.equal(observed.url, "http://localhost:17896/v1/search");
  assert.equal(observed.init.method, "POST");
  assert.equal(observed.init.redirect, "manual");
  assert.equal(observed.init.headers.authorization, `Bearer ${token}`);
  assert.equal(observed.init.headers["x-mytv-user"], user);
  assert.deepEqual(Object.keys(observed.init.headers).sort(), ["authorization", "content-type", "x-mytv-user"]);
  assert.equal(new TextDecoder().decode(observed.init.body), payload);
  assert.ok(observed.init.signal instanceof AbortSignal);
  assert.equal(response.headers.get("x-upstream-secret"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-type"), /^application\/json/);
});

test("accepts every known operation and rejects unknown routes before binding", async () => {
  const seen = [];
  const env = envWith(async (url) => {
    seen.push(url);
    return Response.json({ ok: true, providers: [] });
  });
  for (const op of ["providers", "health", "search", "home", "detail", "library", "reopen", "categories", "list", "resolve"]) {
    const response = await handleRequest(request({ url: `https://hghub.internal/v1/${op}`, body: "{}" }), env);
    assert.equal(response.status, 200, op);
  }
  const rejected = await handleRequest(request({ url: "https://hghub.internal/v1/arbitrary" }), env);
  assert.equal(rejected.status, 404);
  assert.equal(seen.length, 10);
});

test("forwards ordinary library and reopen calls and rejects private scope", async () => {
  const seen = [];
  const env = envWith(async (url, init) => {
    seen.push({ url, init });
    return Response.json({ items: [] });
  });
  for (const [op, body] of [["library", { action: "list" }], ["reopen", { key: "a".repeat(64) }]]) {
    const response = await handleRequest(request({
      url: `https://hghub.internal/v1/${op}`,
      body: JSON.stringify(body),
    }), env);
    assert.equal(response.status, 200, op);
    assert.equal(seen.at(-1).url, `http://localhost:17896/v1/${op}`);
    assert.equal(seen.at(-1).init.headers["x-mytv-user"], user);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(seen.at(-1).init.body)), body);

    const privateResponse = await handleRequest(request({
      url: `https://hghub.internal/v1/${op}`,
      body: JSON.stringify({ ...body, space: "private" }),
      headers: { "x-mytv-private-binding": "a".repeat(43) },
    }), env);
    assert.equal(privateResponse.status, 400, op);
  }
  assert.equal(seen.length, 2);
});

test("rejects wrong ingress authority, query, and non-POST requests", async () => {
  let calls = 0;
  const env = envWith(async () => { calls++; return Response.json({ ok: true }); });
  for (const req of [
    request({ url: "https://example.com/v1/health" }),
    request({ url: "http://hghub.internal/v1/health" }),
    request({ url: "https://hghub.internal/v1/health?x=1" }),
    request({ url: "https://hghub.internal/v1/health", method: "GET" }),
  ]) {
    const response = await handleRequest(req, env);
    assert.ok(response.status >= 400);
  }
  assert.equal(calls, 0);
});

test("limits incoming JSON and validates user and content type", async () => {
  let calls = 0;
  const env = envWith(async () => { calls++; return Response.json({ ok: true }); });
  const tooLarge = await handleRequest(request({ body: JSON.stringify({ value: "x".repeat(5000) }) }), env);
  assert.equal(tooLarge.status, 413);

  const noUser = await handleRequest(request({ headers: { "x-mytv-user": "bad/user" } }), env);
  assert.equal(noUser.status, 401);
  const wrongType = await handleRequest(request({ headers: { "content-type": "text/plain" } }), env);
  assert.equal(wrongType.status, 400);
  const malformed = await handleRequest(request({ body: "[]" }), env);
  assert.equal(malformed.status, 400);
  assert.equal(calls, 0);
});

test("requires configured token and binding without exposing secret details", async () => {
  let response = await handleRequest(request(), envWith(async () => Response.json({}), "short"));
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /short/);
  response = await handleRequest(request(), { HGHUB_TOKEN: token });
  assert.equal(response.status, 503);
});

test("does not follow or expose an upstream redirect", async () => {
  let observedInit;
  const response = await handleRequest(request(), envWith(async (_url, init) => {
    observedInit = init;
    return new Response(null, { status: 302, headers: { location: "https://public.example/video" } });
  }));
  assert.equal(observedInit.redirect, "manual");
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
  assert.match((await json(response)).error.code, /redirect/);
});

test("maps upstream timeout and binding failures to safe JSON", async () => {
  const timeout = await handleRequest(request(), envWith(async () => {
    throw Object.assign(new Error("token must not appear"), { name: "TimeoutError" });
  }));
  assert.equal(timeout.status, 504);
  assert.doesNotMatch(await timeout.text(), /token must not appear/);

  const failure = await handleRequest(request(), envWith(async () => { throw new Error(token); }));
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), new RegExp(token));

  const bodyTimeout = await handleRequest(request(), envWith(async () => new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(Object.assign(new Error("private timeout detail"), { name: "TimeoutError" }));
      },
    }),
    { headers: { "content-type": "application/json" } },
  )));
  assert.equal(bodyTimeout.status, 504);
  assert.doesNotMatch(await bodyTimeout.text(), /private timeout detail/);
});

test("caps upstream JSON and rejects non-JSON or media responses", async () => {
  const oversized = await handleRequest(request(), envWith(async () =>
    new Response(JSON.stringify({ data: "x".repeat(256 * 1024) }), {
      headers: { "content-type": "application/json" },
    }),
  ));
  assert.equal(oversized.status, 502);
  assert.match((await json(oversized)).error.code, /too_large/);

  const media = await handleRequest(request(), envWith(async () =>
    new Response("media bytes", { headers: { "content-type": "video/mp4" } }),
  ));
  assert.equal(media.status, 502);
  assert.match((await json(media)).error.code, /invalid_response/);

  const invalidJson = await handleRequest(request(), envWith(async () =>
    new Response("<html>bad</html>", { headers: { "content-type": "application/json" } }),
  ));
  assert.equal(invalidJson.status, 502);
});

test("preserves only JSON service status and body", async () => {
  const response = await handleRequest(request(), envWith(async () =>
    Response.json({ error: { code: "invalid_body", message: "safe" } }, {
      status: 400,
      headers: { "www-authenticate": "secret", "x-internal": "private" },
    }),
  ));
  assert.equal(response.status, 400);
  assert.deepEqual(await json(response), { error: { code: "invalid_body", message: "safe" } });
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(response.headers.get("x-internal"), null);
});

test("private scope requires a binding and forwards no browser credentials", async () => {
  const grant = "a".repeat(43);
  let forwards = 0;
  const env = envWith(async (_, init) => {
    forwards++;
    assert.equal(init.headers["x-mytv-private-binding"], grant);
    assert.equal(init.headers.cookie, undefined);
    return Response.json({providers: []});
  });
  const send = (body, binding) => handleRequest(request({
    url: "https://hghub.internal/v1/providers", body: JSON.stringify(body),
    headers: binding ? {"x-mytv-private-binding": binding, cookie: "test"} : {},
  }), env);
  assert.equal((await send({space:"private"})).status, 400);
  assert.equal((await send({}, grant)).status, 400);
  assert.equal((await send({space:"private"}, grant)).status, 200);
  assert.equal(forwards, 1);
});

test("admin transport restricts larger payloads and forwards catalog version separately", async () => {
  const seen = [];
  const env=envWith(async (_,init)=>{seen.push(init.headers);return Response.json({ok:true})});
  const url="https://hghub.internal/v1/manage";
  const body=JSON.stringify({action:"preview",code:"x".repeat(4500)});
  assert.equal((await handleRequest(request({url,body}),env)).status,403);
  assert.equal((await handleRequest(request({url,body,headers:{"x-mytv-admin":"1"}}),env)).status,200);
  assert.equal(seen[0]["x-mytv-admin"],"1");
  const section="https://hghub.internal/v1/section";
  assert.equal((await handleRequest(request({url:section,body}),env)).status,413);
  assert.equal((await handleRequest(request({url:section,headers:{"x-mytv-admin":"1","x-mytv-catalog":"2"}}),env)).status,200);
  assert.equal(seen[1]["x-mytv-admin"],undefined);
  assert.equal(seen[1]["x-mytv-catalog"],"2");
});

test("diagnostics and observations require admin; cover keeps a narrow user context", async () => {
  const seen=[];
  const env=envWith(async (_,init)=>{seen.push(init.headers);return Response.json({ok:true})});
  for(const op of ["diagnose","observe"]){
    const url="https://hghub.internal/v1/"+op;
    assert.equal((await handleRequest(request({url}),env)).status,403);
    assert.equal((await handleRequest(request({url,headers:{"x-mytv-admin":"1"}}),env)).status,200);
    assert.equal(seen.at(-1)["x-mytv-admin"],"1");
  }
  await handleRequest(request({url:"https://hghub.internal/v1/cover",headers:{"x-mytv-admin":"1"}}),env);
  assert.equal(seen.at(-1)["x-mytv-admin"],undefined);
});
