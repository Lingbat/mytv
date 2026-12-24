import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { bindPrivacyLockLifecycle, createPrivacyAutoLockPreference }: any = await import(
  pathToFileURL(resolve("public/assets/privacy-auto-lock.js")).href,
);

function makeStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe("privacy auto-lock preference", () => {
  it("defaults to the existing lock behavior and stores a separate value for each account", () => {
    const storage = makeStorage();
    const memberA = createPrivacyAutoLockPreference(storage, "member-a");
    const memberB = createPrivacyAutoLockPreference(storage, "member-b");

    expect(memberA.get()).toBe(true);
    expect(memberA.set(false)).toBe(true);
    expect(createPrivacyAutoLockPreference(storage, "member-a").get()).toBe(false);
    expect(createPrivacyAutoLockPreference(storage, "member-b").get()).toBe(true);
    expect(memberA.key).not.toBe(memberB.key);
  });

  it("uses the default for missing identity, invalid values, and blocked storage", () => {
    const invalid = makeStorage({ "mytv.privacy.auto-lock.v1.member": "maybe" });
    const unavailable = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    expect(createPrivacyAutoLockPreference(invalid, "member").get()).toBe(true);
    expect(createPrivacyAutoLockPreference(unavailable, "member").get()).toBe(true);

    const noIdentity = createPrivacyAutoLockPreference(makeStorage(), "");
    expect(noIdentity.key).toBe("");
    expect(noIdentity.get()).toBe(true);
    expect(noIdentity.set(false)).toBe(false);
    expect(noIdentity.get()).toBe(false);
  });

  it("keeps the current-page choice if persistence fails", () => {
    const preference = createPrivacyAutoLockPreference({
      getItem: () => null,
      setItem: () => { throw new Error("quota exceeded"); },
    }, "member");

    expect(preference.set(false)).toBe(false);
    expect(preference.get()).toBe(false);
  });

  it("accepts a preference update from another tab", () => {
    const preference = createPrivacyAutoLockPreference(makeStorage(), "member");
    preference.sync("0");
    expect(preference.get()).toBe(false);
    preference.sync("1");
    expect(preference.get()).toBe(true);
    preference.sync("invalid");
    expect(preference.get()).toBe(true);
  });
});

describe("privacy lock lifecycle", () => {
  function mountLifecycle(enabled: () => boolean) {
    const doc = new EventTarget() as EventTarget & {hidden: boolean; visibilityState: string};
    const win = new EventTarget();
    doc.hidden = false;
    doc.visibilityState = "visible";
    const lock = vi.fn();
    const cleanup = bindPrivacyLockLifecycle({doc, win, isAutoLockEnabled: enabled, lock});
    return {doc, win, lock, cleanup};
  }

  it("locks on blur and hidden visibility by default", () => {
    const lifecycle = mountLifecycle(() => true);
    lifecycle.win.dispatchEvent(new Event("blur"));
    lifecycle.doc.hidden = true;
    lifecycle.doc.visibilityState = "hidden";
    lifecycle.doc.dispatchEvent(new Event("visibilitychange"));
    expect(lifecycle.lock.mock.calls).toEqual([["blur"], ["visibility"]]);
    lifecycle.cleanup();
  });

  it("suppresses blur and temporary hidden locks while disabled", () => {
    const lifecycle = mountLifecycle(() => false);
    lifecycle.win.dispatchEvent(new Event("blur"));
    lifecycle.doc.hidden = true;
    lifecycle.doc.visibilityState = "hidden";
    lifecycle.doc.dispatchEvent(new Event("visibilitychange"));
    expect(lifecycle.lock).not.toHaveBeenCalled();
    lifecycle.cleanup();
  });

  it("always locks on actual page departure while the preference is disabled", () => {
    const lifecycle = mountLifecycle(() => false);
    lifecycle.win.dispatchEvent(new Event("pagehide"));
    lifecycle.win.dispatchEvent(new Event("beforeunload"));
    expect(lifecycle.lock.mock.calls).toEqual([["pagehide"], ["beforeunload"]]);
    lifecycle.cleanup();
  });

  it("removes its event handlers when the view is destroyed", () => {
    const lifecycle = mountLifecycle(() => true);
    lifecycle.cleanup();
    lifecycle.win.dispatchEvent(new Event("blur"));
    lifecycle.doc.hidden = true;
    lifecycle.doc.dispatchEvent(new Event("visibilitychange"));
    lifecycle.win.dispatchEvent(new Event("pagehide"));
    expect(lifecycle.lock).not.toHaveBeenCalled();
  });
});
