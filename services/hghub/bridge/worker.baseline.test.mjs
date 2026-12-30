// A2 ECS 媒体出站基线（L0 现状反例测试）。
//
// 目的：把 HGhub Bridge Worker 当前转发行为固定下来，供 strict-direct 迁移
// 对照。现状是：所有操作只转发为固定内部通道的 JSON POST，不中继媒体响应。
// 详见 docs/architecture/baseline/A2-ecs-media-egress.md（矩阵 E21）。
//
// 仅使用本地回环与内存记录，不访问真实网络。
import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "./worker.mjs";

const token = "node-test-token-value-with-at-least-32-characters";
const user = "alice.1";

function request({ url = "https://hghub.internal/v1/resolve", body = "{}", headers = {} } = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mytv-user": user, ...headers },
    body,
  });
}

function envWith(fetch) {
  return { HGHUB_TOKEN: token, HGHUB_VPC: { fetch } };
}

test("L0 baseline: bridge forwards resolve as JSON POST to fixed internal tunnel host", async () => {
  let observed;
  const response = await handleRequest(
    request({
      body: JSON.stringify({ provider: "demo.source", mediaId: "m", playlistId: "p", episodeId: "e" }),
    }),
    envWith(async (url, init) => {
      observed = { url, init };
      return Response.json({ mode: "direct", url: "https://media.example.com/master.m3u8", format: "hls" });
    }),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    mode: "direct",
    url: "https://media.example.com/master.m3u8",
    format: "hls",
  });
  // L0 现状：出站仅固定内部通道（HGHUB_VPC → localhost:17896），JSON-only，
  // 不跟随重定向（worker.mjs:7-9、181-185）。
  assert.equal(observed.url, "http://localhost:17896/v1/resolve");
  assert.equal(observed.init.method, "POST");
  assert.equal(observed.init.headers["content-type"], "application/json");
  assert.equal(observed.init.headers.authorization, `Bearer ${token}`);
  assert.equal(observed.init.headers["x-mytv-user"], user);
});

test("L0 baseline: bridge rejects upstream media responses instead of relaying bytes", async () => {
  // L0 现状：上游返回非 JSON（例如媒体字节）时拒绝转发（worker.mjs:193-199）。
  const response = await handleRequest(
    request(),
    envWith(async () =>
      new Response("fake-media-bytes", {
        status: 200,
        headers: { "content-type": "video/mp4" },
      }),
    ),
  );
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, "upstream_invalid_response");
});

test("L0 baseline: bridge does not follow upstream redirects", async () => {
  // L0 现状：上游 3xx 被拒绝而不是跟随（worker.mjs:186-189）。
  const response = await handleRequest(
    request(),
    envWith(async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/" } })),
  );
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, "upstream_redirect");
});
