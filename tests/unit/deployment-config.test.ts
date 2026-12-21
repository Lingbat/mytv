import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(resolve(ROOT, file), "utf8"));

describe("MyTV 部署配置", () => {
  it("只让 /api/* 与 /p/* 进入 Pages Functions，静态资源不计入 Workers 请求", () => {
    const routes = readJson("public/_routes.json") as {
      version?: number;
      include?: string[];
      exclude?: string[];
    };
    expect(routes.version).toBe(1);
    expect(routes.include?.slice().sort()).toEqual(["/api/*", "/p/*"]);
    expect(routes.exclude ?? []).toEqual([]);
  });

  it("A 与 B 使用不同 D1，DB binding 名保持一致", () => {
    const live = readJson("wrangler.jsonc") as {
      name: string;
      d1_databases: Array<{ binding: string; database_id: string; database_name: string }>;
    };
    const beta = readJson("wrangler.beta.jsonc") as {
      name: string;
      d1_databases: Array<{ binding: string; database_id: string; database_name: string }>;
    };
    expect(live.d1_databases).toHaveLength(1);
    expect(beta.d1_databases).toHaveLength(1);
    expect(live.d1_databases[0].binding).toBe("DB");
    expect(beta.d1_databases[0].binding).toBe("DB");
    expect(beta.name).toBe("mytv-beta");
    expect(beta.d1_databases[0].database_id).not.toBe(live.d1_databases[0].database_id);
    expect(beta.d1_databases[0].database_name).not.toBe(live.d1_databases[0].database_name);
  });

  it("B 构建命令先切换到 beta Wrangler 配置", () => {
    const pkg = readJson("package.json") as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["build:pages:beta"]).toBe(
      "node scripts/prepare-beta-build.mjs && npm run build:pages",
    );
  });
});
