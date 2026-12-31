import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const ROOT = process.cwd();
const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(resolve(ROOT, file), "utf8"));

describe("MyTV 部署配置", () => {
  it("让 HTML 导航进入 Pages Worker 以注入运行时 CSP，同时排除静态资源", () => {
    const routes = readJson("public/_routes.json") as {
      version?: number;
      include?: string[];
      exclude?: string[];
    };
    const excludedStaticPaths = [
      "/assets/*",
      "/icons/*",
      "/examples/*",
      "/plugins/*",
      "/favicon.svg",
      "/site.webmanifest",
      "/sw.js",
      "/quickjs-LICENSE.txt",
    ];
    expect(routes.version).toBe(1);
    expect(routes.include).toEqual(["/*"]);
    expect(routes.exclude?.slice().sort()).toEqual(excludedStaticPaths.slice().sort());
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

  it("B 构建命令保留 Pages 的预构建入口", () => {
    const pkg = readJson("package.json") as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["build:pages:beta"]).toBe(
      "node scripts/prepare-beta-build.mjs && npm run build:pages -- --beta",
    );
  });
});

const fixtures: string[] = [];
function scratch() {
  const cwd = mkdtempSync(resolve(tmpdir(), "mytv-release-"));
  fixtures.push(cwd);
  return cwd;
}

afterEach(() => {
  for (const cwd of fixtures.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

describe("发布隔离", () => {
  it("package-lock 和应用版本同步", () => {
    const pkg = readJson("package.json") as { version: string };
    const lock = readJson("package-lock.json") as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
  });

  it("main/dev 与 PR 运行 CI，部署凭据只注入 main 发布步骤", () => {
    const workflow = readFileSync(resolve(ROOT, ".github/workflows/deploy-production.yml"), "utf8");
    expect(workflow).toContain("push:\n    branches: [main, dev]");
    expect(workflow).toContain("pull_request:\n    branches: [main, dev]");
    const [ci, deploy] = workflow.split("- name: Deploy to mytv-live");
    expect(ci).toContain("npm run typecheck");
    expect(ci).toContain("npm test");
    expect(ci).not.toContain("secrets.");
    expect(deploy).toContain(
      "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
    );
    expect(deploy).toContain("secrets.CLOUDFLARE_API_TOKEN");
    expect(deploy).toContain('"$CLOUDFLARE_PAGES_PROJECT" == "mytv-live"');
    expect(deploy).toContain("--branch main");
  });

  it("本地生产发布仅接受干净的 main 工作区", () => {
    const pkg = readJson("package.json") as { scripts: Record<string, string> };
    expect(pkg.scripts.deploy).toMatch(/^node scripts\/require-main\.mjs && /);
    const cwd = scratch();
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    const guard = () => spawnSync(process.execPath, [resolve(ROOT,"scripts/require-main.mjs")], { cwd });
    git("init", "--initial-branch=dev");
    expect(guard().status).toBe(1);
    git("symbolic-ref", "HEAD", "refs/heads/main");
    expect(guard().status).toBe(0);
    writeFileSync(resolve(cwd, "unsaved.txt"), "untracked");
    expect(guard().status).toBe(1);
  });

  it("本地仅校验 B，Pages 仅 dev 使用 B 配置，拒绝与 A 共用数据库", () => {
    const cwd = scratch();
    mkdirSync(resolve(cwd, "scripts"));
    for (const path of ["scripts/prepare-beta-build.mjs", "wrangler.jsonc", "wrangler.beta.jsonc"]) {
      copyFileSync(resolve(ROOT, path), resolve(cwd, path));
    }
    const config = (path = "wrangler.jsonc") =>
      JSON.parse(readFileSync(resolve(cwd, path), "utf8"));
    const prepare = (branch?: string) =>
      spawnSync(process.execPath, ["scripts/prepare-beta-build.mjs"], {
        cwd,
        env: { ...process.env, CF_PAGES: branch ? "1" : undefined, CF_PAGES_BRANCH: branch },
      });
    const original = config();
    expect(prepare().status).toBe(0);
    expect(config()).toEqual(original);
    expect(prepare("main").status).toBe(1);
    expect(config()).toEqual(original);
    const beta = config("wrangler.beta.jsonc");
    const wrongConfig = { ...original, d1_databases: beta.d1_databases };
    writeFileSync(resolve(cwd, "wrangler.jsonc"), JSON.stringify(wrongConfig));
    expect(prepare("dev").status).toBe(1);
    expect(config()).toEqual(wrongConfig);
    writeFileSync(resolve(cwd, "wrangler.jsonc"), JSON.stringify(original));
    expect(prepare("dev").status).toBe(0);
    expect(config()).toEqual(beta);
  });
});
