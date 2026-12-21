/**
 * Cloudflare Pages Git build for the B project (mytv-beta).
 *
 * The public repository keeps one default wrangler.jsonc for A (mytv-live) and
 * a separate wrangler.beta.jsonc for B (mytv-beta). Cloudflare's Git build
 * reads wrangler.jsonc from the build output workspace, so this prebuild step
 * swaps in the beta configuration for B only. A's direct Actions deployment
 * and local development keep using the default configuration unchanged.
 */
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const beta = path.join(root, "wrangler.beta.jsonc");
const target = path.join(root, "wrangler.jsonc");

const parsed = JSON.parse(await readFile(beta, "utf8"));
if (
  !parsed ||
  parsed.name !== "mytv-beta" ||
  !Array.isArray(parsed.d1_databases) ||
  parsed.d1_databases.length !== 1 ||
  parsed.d1_databases[0]?.binding !== "DB"
) {
  throw new Error("wrangler.beta.jsonc 缺少 mytv-beta 的 DB 配置");
}

await copyFile(beta, target);
console.log("Using wrangler.beta.jsonc for the mytv-beta build.");
