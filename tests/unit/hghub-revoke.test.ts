import { expect, it, vi } from "vitest";
import type { AuthContext } from "../../src/worker/types";
import type { Env } from "../../src/worker/env";
import { revokePrivacyGrantForSession } from "../../src/worker/lib/privacy";

it("先撤销 D1 授权，再通知隔离宿主；通信故障不阻止锁定", async () => {
  const grant = "g".repeat(43);
  let locked = false;
  const bridge = vi.fn(async (url:string, init:RequestInit) => {
    expect(locked).toBe(true);
    expect(url).toBe("https://hghub.internal/v1/revoke");
    expect(init.body).toBe('{"space":"private"}');
    throw new Error("fixture outage");
  });
  const env = { SIGNING_SECRET:"fixture", HGHUB_BRIDGE:{fetch:bridge}, DB:{
    prepare(sql:string) {
      expect(sql).toContain("DELETE FROM privacy_grants");
      return {bind(hash:string){expect(hash).toBe("session");return this;},async first(){locked=true;return {grant_id:grant};}};
    }
  }} as unknown as Env;
  await revokePrivacyGrantForSession(env,{user:{id:"alice"},sessionHash:"session"} as AuthContext);
  expect(bridge).toHaveBeenCalledOnce();
  const [url, init] = bridge.mock.calls[0];
  expect(url).toContain("/revoke");
  expect(init.body).toBe('{"space":"private"}');
  const headers = new Headers(init.headers);
  expect(headers.get("x-mytv-user")).toBe("alice");
  expect(headers.get("x-mytv-private-binding")).toHaveLength(43);
  expect(headers.get("x-mytv-private-binding")).not.toBe(grant);
});
