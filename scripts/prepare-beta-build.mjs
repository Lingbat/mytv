// Pages reads wrangler.jsonc after the build. Only its disposable dev checkout
// may swap configurations. Local builds validate the bindings and build assets
// without changing the default target of subsequent deployments or migrations.
import { copyFile, readFile } from "node:fs/promises";

const live = new URL("../wrangler.jsonc", import.meta.url);
const beta = new URL("../wrangler.beta.jsonc", import.meta.url);

async function database(file, project) {
  const config = JSON.parse(await readFile(file, "utf8"));
  const databases = config.d1_databases;
  if (
    config.name !== project ||
    !Array.isArray(databases) ||
    databases.length !== 1 ||
    databases[0]?.binding !== "DB" ||
    !databases[0].database_id
  ) {
    throw new Error(project + " 的 D1 配置无效");
  }
  return databases[0].database_id;
}

if (await database(live, "mytv-live") === await database(beta, "mytv-beta")) {
  throw new Error("mytv-live 和 mytv-beta 必须使用不同的 D1");
}

if (process.env.CF_PAGES || process.env.CF_PAGES_BRANCH) {
  if (process.env.CF_PAGES !== "1" || process.env.CF_PAGES_BRANCH !== "dev") {
    throw new Error("mytv-beta 仅允许在 Cloudflare Pages 的 dev 分支构建");
  }
  await copyFile(beta, live);
  console.log("Using wrangler.beta.jsonc for the mytv-beta build.");
} else {
  console.log("Local beta build validated. Leaving wrangler.jsonc unchanged.");
}
