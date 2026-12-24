import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createPinEntry } = await import(pathToFileURL(resolve("public/assets/pin-entry.js")).href);

class Node extends EventTarget {
  attributes = new Map<string, string>();
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  listeners = new Map<string, EventListener[]>();

  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: EventListener) {
    const list = this.listeners.get(type) || [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  dispatch(type: string, init: Record<string, unknown> = {}) {
    const event = Object.assign(new Event(type, {cancelable: true}), init);
    for (const listener of this.listeners.get(type) || []) listener(event);
    return event;
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

function fakeH(_tag: string, attrs: Record<string, unknown>) {
  const node = new Node();
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "on") continue;
    if (value === true) node.setAttribute(key, "");
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, value);
  }
  return node;
}

describe("createPinEntry", () => {
  it("uses a non-password field, omits the name and masks the value property", () => {
    const input = createPinEntry(fakeH, {type: "password", name: "password", value: "123456"});
    expect(input.getAttribute("type")).toBe("text");
    expect(input.getAttribute("name")).toBeNull();
    expect(input.getAttribute("value")).toBeNull();
    expect(input.value).toBe("123456");
    expect((input as any).valueLength).toBe(6);
  });

  it("accepts keyboard digits, paste, backspace and clear without exposing plaintext", () => {
    const input = createPinEntry(fakeH, {});
    input.dispatch("keydown", {key: "1"});
    input.dispatch("keydown", {key: "2"});
    input.dispatch("paste", {clipboardData: {getData: () => "3x45"}});
    expect(input.value).toBe("12345");

    input.selectionStart = 5;
    input.selectionEnd = 5;
    input.dispatch("keydown", {key: "Backspace"});
    expect(input.value).toBe("1234");

    input.dispatch("keydown", {key: "a", ctrlKey: true});
    input.dispatch("keydown", {key: "Backspace"});
    expect(input.value).toBe("");
  });

  it("sanitizes programmatic assignment and never persists data", () => {
    const input = createPinEntry(fakeH, {autocomplete: "new-password"});
    input.value = "12-34ab567";
    expect(input.value).toBe("123456");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect([...input.attributes.values()].join(" ")).not.toContain("123456");
    expect(vi.isMockFunction((input as any).setItem)).toBe(false);
  });
});
