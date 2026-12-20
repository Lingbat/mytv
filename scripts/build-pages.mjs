/**
 * Build a self-contained Cloudflare Pages output directory.
 *
 * Pages advanced mode uses `_worker.js` at the root of the static output.
 * The same Worker entrypoint serves `/api/*`, `/p/*` and falls back to
 * `env.ASSETS` for the SPA assets; the Pages runtime provides that binding.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist", "pages");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await cp(path.join(root, "public"), outDir, { recursive: true });
await build({
  entryPoints: [path.join(root, "src", "worker", "index.ts")],
  outfile: path.join(outDir, "_worker.js"),
  bundle: true,
  external: ["cloudflare:sockets"],
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  target: "es2022",
  minify: true,
  legalComments: "none",
  logLevel: "info",
});

console.log(`Pages output ready: ${path.relative(root, outDir)}/`);
