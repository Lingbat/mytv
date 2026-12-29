import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "./worker.mjs";

test("forwards an exact metadata refresh marker for catalog operations", async () => {
  let received;
  const binding = {
    async fetch(input, init) {
      received = { input, init };
      return Response.json({ items: [] });
    },
  };
  const requestBody = { provider: "demo" };
  const request = new Request("https://hghub.internal/v1/home", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-mytv-user": "catalog-user",
      "x-mytv-catalog": "2",
      "x-mytv-refresh": "1",
    },
    body: JSON.stringify(requestBody),
  });
  const response = await handleRequest(request, {
    HGHUB_TOKEN: "fixture-token-with-32-characters-minimum",
    HGHUB_VPC: binding,
  });

  assert.equal(response.status, 200);
  assert.equal(new Headers(received.init.headers).get("x-mytv-refresh"), "1");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(received.init.body)), requestBody);
  assert.equal(new Headers(received.init.headers).get("x-mytv-user"), "catalog-user");
});

test("does not forward refresh markers on other operations or with another value", async () => {
  const forwarded = [];
  const binding = {
    async fetch(_input, init) {
      forwarded.push(new Headers(init.headers).get("x-mytv-refresh"));
      return Response.json({ items: [] });
    },
  };
  const env = { HGHUB_TOKEN: "fixture-token-with-32-characters-minimum", HGHUB_VPC: binding };
  for (const [operation, marker] of [["search", "1"], ["home", "true"]]) {
    const request = new Request(`https://hghub.internal/v1/${operation}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mytv-user": "catalog-user",
        "x-mytv-catalog": "2",
        "x-mytv-refresh": marker,
      },
      body: JSON.stringify(operation === "search" ? { provider: "demo", query: "term" } : { provider: "demo" }),
    });
    const response = await handleRequest(request, env);
    assert.equal(response.status, 200);
  }
  assert.deepEqual(forwarded, [null, null]);
});
