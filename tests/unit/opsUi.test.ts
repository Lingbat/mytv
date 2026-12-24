import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const app = readFileSync(resolve(process.cwd(), "public/assets/app.js"), "utf8");
const html = readFileSync(resolve(process.cwd(), "public/index.html"), "utf8");
const css = readFileSync(resolve(process.cwd(), "public/assets/styles.css"), "utf8");

function templateById(source: string, id: string): string {
  const start = source.indexOf(`<template id="${id}">`);
  expect(start, `missing template ${id}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("</template>", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

const auditTemplate = templateById(html, "tpl-admin-audit");
const pureBlock = app.match(/\/\/ <audit-ui-pure>\n([\s\S]*?)\n\/\/ <\/audit-ui-pure>/);
expect(pureBlock, "missing audit UI pure helper block").toBeTruthy();

const auditQuery = new Function(
  pureBlock![1] + "\nreturn { auditUnixSeconds, buildAuditQuery };",
)() as {
  auditUnixSeconds(value: unknown): string;
  buildAuditQuery(filters?: Record<string, unknown>): string;
};

describe("admin operation log UI", () => {
  it("renames the audit tab and offers cross-user filters and paging controls", () => {
    expect(html).toContain('<span class="admin-tab-label">操作日志</span>');
    expect(auditTemplate).toContain("管理员可查看所有用户的操作记录");
    for (const id of [
      "audit-category-filter",
      "audit-query",
      "audit-from",
      "audit-to",
      "audit-reset-btn",
      "audit-prev-btn",
      "audit-next-btn",
      "audit-page-status",
    ]) {
      expect(auditTemplate).toContain(`id="${id}"`);
    }
    for (const category of ["admin", "user", "playback"]) {
      expect(auditTemplate).toContain(`value="${category}"`);
    }
  });

  it("keeps the original unfiltered first request", () => {
    expect(auditQuery.buildAuditQuery()).toBe("/api/admin/audit?limit=50");
    expect(auditQuery.buildAuditQuery({ category: "", q: "  ", offset: 0 }))
      .toBe("/api/admin/audit?limit=50");
  });

  it("sends category, user/action query, Unix-second range, offset and limit", () => {
    const url = new URL(auditQuery.buildAuditQuery({
      category: "playback",
      q: "  alice  ",
      from: "2026-12-24T12:00:00.000Z",
      to: "2026-12-24T13:00:00.000Z",
      offset: 50,
    }), "https://mytv.invalid");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "50",
      category: "playback",
      q: "alice",
      from: String(Math.floor(Date.parse("2026-12-24T12:00:00.000Z") / 1000)),
      to: String(Math.floor(Date.parse("2026-12-24T13:00:00.000Z") / 1000)),
      offset: "50",
    });
  });

  it("omits unsupported categories and converts date input to Unix seconds", () => {
    const url = new URL(auditQuery.buildAuditQuery({ category: "other", offset: -10 } ), "https://mytv.invalid");
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: "50" });
    expect(auditQuery.auditUnixSeconds("2026-12-24T12:00:00.000Z"))
      .toBe(String(Math.floor(Date.parse("2026-12-24T12:00:00.000Z") / 1000)));
    expect(auditQuery.auditUnixSeconds("invalid")).toBe("");
  });

  it("uses entries and hasMore from the API response and resets paging for new filters", () => {
    const renderer = app.slice(app.indexOf("function renderAuditTab(panel)"), app.indexOf("/* ------------------------------- 管理 · AI 与 TMDB", app.indexOf("function renderAuditTab(panel)")));
    expect(renderer).toContain("Array.isArray(data && data.entries)");
    expect(renderer).toContain("data && data.hasMore === true");
    expect(renderer).toContain("offset = 0");
    expect(renderer).toContain("offset += pageSize");
    expect(renderer).toContain("offset - pageSize");
    expect(renderer).toContain("category: categoryInput.value");
    expect(renderer).toContain("q: queryInput.value");
    expect(renderer).toContain("from: fromInput.value");
    expect(renderer).toContain("to: toInput.value");
  });

  it("reflows the filters and log rows for narrow screens", () => {
    expect(css).toContain(".audit-filters");
    expect(css).toContain("@media (max-width: 600px)");
    expect(css).toContain(".audit-table td::before");
    expect(css).toContain("content: attr(data-label)");
  });
});
