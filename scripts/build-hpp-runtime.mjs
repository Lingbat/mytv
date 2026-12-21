/**
 * Build the browser-only HPP Worker.
 *
 * QuickJS's single-file browser release embeds its WASM payload in the bundle,
 * so the result needs no CDN, separate .wasm request, or remote execution
 * service. Plugin source is evaluated only by QuickJS inside the Worker.
 */
import { build } from "esbuild";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "public", "assets", "hpp-worker.js");

await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, "src", "hpp", "worker.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  conditions: ["browser", "worker", "import", "default"],
  mainFields: ["browser", "module", "main"],
  charset: "utf8",
  minify: true,
  legalComments: "none",
  sourcemap: false,
  treeShaking: true,
  logLevel: "info",
});

const info = await stat(outfile);
console.log(`HPP runtime ready: ${path.relative(root, outfile)} (${info.size} bytes)`);
