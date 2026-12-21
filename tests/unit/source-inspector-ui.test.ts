import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { inspectionInput, mountSourceInspector } = await import(
  pathToFileURL(resolve("public/assets/source-inspector.js")).href
);

describe("admin source inspector", () => {
  it("distinguishes a single remote address from pasted text and enforces limits", () => {
    const text = "新闻,#genre#\n早报,https://tv.example/news.m3u8";
    const url = "https://tv.example/dir/list.json";
    expect(inspectionInput("  " + url + "\n")).toEqual({ inputKind: "url", remoteUrl: url });
    expect(inspectionInput(text)).toEqual({ inputKind: "text", text });
    expect(() => inspectionInput("http://tv.example/list.json")).toThrow(/HTTPS/);
    expect(() => inspectionInput("影".repeat(350000))).toThrow(/1 MiB/);
  });

  it("leaves older live-source templates usable without the new panel", () => {
    const apiRequest = vi.fn();
    expect(() => mountSourceInspector({ querySelector: () => null }, { apiRequest })).not.toThrow();
    expect(apiRequest).not.toHaveBeenCalled();
    const html = readFileSync("public/index.html", "utf8");
    expect(html).toMatch(/id="inspect-panel" hidden/);
    expect(readFileSync("public/assets/app.js", "utf8")).toContain("import('./source-inspector.js')");
  });

  it("ignores a late response after the administrator edits the input", async () => {
    const form = new EventTarget();
    const input = Object.assign(new EventTarget(), { value: "https://tv.example/list.json" });
    const result = { hidden: true, replaceChildren: vi.fn() };
    const error = { hidden: true, textContent: "" };
    const fields: Record<string, object> = {
      form, input, submit: {}, result, error, panel: {}, back: new EventTarget(),
    };
    const root = { isConnected: true, querySelector: (id: string) => fields[id.slice("#inspect-".length)] };
    let reject!: (reason: Error) => void;
    const pending = new Promise((_, fail) => { reject = fail; });
    const apiRequest = vi.fn(() => pending);
    mountSourceInspector(root, { apiRequest });
    form.dispatchEvent(new Event("submit"));
    expect(apiRequest).toHaveBeenCalledWith("/api/admin/sources/inspect", {
      method: "POST", body: { inputKind: "url", remoteUrl: input.value },
    });
    input.dispatchEvent(new Event("input"));
    reject(new Error("old request"));
    await pending.catch(() => undefined);
    expect(error.hidden).toBe(true);
    expect(result.hidden).toBe(true);
  });
});
