/**
 * Build a self-contained Cloudflare Pages output directory.
 *
 * Pages advanced mode uses `_worker.js` at the root of the static output.
 * The same Worker entrypoint serves `/api/*`, `/p/*` and falls back to
 * `env.ASSETS` for the SPA assets; the Pages runtime provides that binding.
 *
 * The regular build keeps writing to dist/pages. The opt-in Beta direct-pilot
 * build is isolated in dist/pages-pilot and never changes files in public/.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { build } from "esbuild";
import { withHghubMediaHosts, withBetaMediaHosts } from "./hghub-csp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NORMAL_SW_CACHE_PREFIX = "const CACHE_PREFIX = 'mytv-shell-';";
const PILOT_SW_CACHE_PREFIX = "const CACHE_PREFIX = 'mytv-shell-pilot-';";
const DIRECT_PILOT_SHELL_ASSET = "  '/assets/app.js',\n";
const NORMAL_SHELL_CACHE_ASSIGNMENT =
  "const SHELL_CACHE = CACHE_PREFIX + 'v' + PWA_VERSION + '-r46';";
const DIRECT_PILOT_APP_BOOTSTRAP =
  "import {installDirectPilot} from './direct-pilot.js'; installDirectPilot({getAuth:()=>authState,Hls:window.Hls});\n";
const MAX_CSP_LINE_LENGTH = 4096;
const TUXIAOBEI_MEDIA_ORIGIN = "https://resource-cdn.tuxiaobei.com";

function normalizePilotOrigin(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || raw !== raw.trim()) {
    throw new Error("Invalid direct pilot media origin");
  }
  if (/[\s,;'"*]/.test(raw)) throw new Error("Invalid direct pilot media origin");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid direct pilot media origin");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/" ||
    parsed.origin !== raw
  ) {
    throw new Error("Invalid direct pilot media origin");
  }
  return parsed.origin;
}

/**
 * Add only exact pinned HTTPS origins to both media-src and connect-src.
 * The origins are computed from the existing real-live pin table at build time
 * and are never stored as address literals in this build script.
 */
export function withDirectPilotMediaOrigins(headers, origins) {
  if (typeof headers !== "string") throw new TypeError("Invalid headers content");
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error("Direct pilot CSP requires pinned origins");
  }
  const normalized = [...new Set(origins.map(normalizePilotOrigin))].sort();
  const eol = headers.includes("\r\n") ? "\r\n" : "\n";
  const lines = headers.split(/\r?\n/);
  const cspIndexes = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*Content-Security-Policy:/i.test(lines[index])) cspIndexes.push(index);
  }
  if (cspIndexes.length !== 1) throw new Error("Expected one direct pilot CSP");

  const index = cspIndexes[0];
  const match = /^(\s*Content-Security-Policy:\s*)(.*)$/i.exec(lines[index]);
  if (!match) throw new Error("Unexpected direct pilot CSP");
  const directives = match[2]
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean);

  for (const name of ["media-src", "connect-src"]) {
    const matches = directives
      .map((directive, directiveIndex) => ({
        directiveIndex,
        tokens: directive.split(/\s+/),
      }))
      .filter(({ tokens }) => tokens[0] === name);
    if (matches.length !== 1) throw new Error(`Unexpected direct pilot CSP directive: ${name}`);
    const [{ directiveIndex, tokens }] = matches;
    for (const origin of normalized) {
      if (!tokens.includes(origin)) tokens.push(origin);
    }
    directives[directiveIndex] = tokens.join(" ");
  }

  const rebuilt = match[1] + directives.join("; ");
  if (rebuilt.length > MAX_CSP_LINE_LENGTH) throw new Error("Direct pilot CSP line is too long");
  lines[index] = rebuilt;
  return lines.join(eol);
}

/**
 * Append the exact Tuxiaobei media origin to media-src only.
 * Every other CSP directive, including connect-src, stays untouched.
 */
export function withTuxiaobeiMediaOrigin(headers) {
  if (typeof headers !== "string") throw new TypeError("Invalid headers content");
  const eol = headers.includes("\r\n") ? "\r\n" : "\n";
  const lines = headers.split(/\r?\n/);
  const cspIndexes = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*Content-Security-Policy:/i.test(lines[index])) cspIndexes.push(index);
  }
  if (cspIndexes.length !== 1) throw new Error("Expected one beta CSP for tuxiaobei");

  const index = cspIndexes[0];
  const match = /^(\s*Content-Security-Policy:\s*)(.*)$/i.exec(lines[index]);
  if (!match) throw new Error("Unexpected beta CSP for tuxiaobei");
  const mediaMatches = [
    ...match[2].matchAll(/(^|;\s*)(media-src)(\s+[^;]*)?(?=;|$)/gi),
  ];
  if (mediaMatches.length !== 1) throw new Error("Unexpected beta CSP directive: media-src");
  const [media] = mediaMatches;
  const tokens = (media[3] || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.includes(TUXIAOBEI_MEDIA_ORIGIN)) tokens.push(TUXIAOBEI_MEDIA_ORIGIN);
  const policy =
    match[2].slice(0, media.index) +
    `${media[1]}${media[2]} ${tokens.join(" ")}` +
    match[2].slice(media.index + media[0].length);
  const rebuilt = match[1] + policy;
  if (rebuilt.length > MAX_CSP_LINE_LENGTH) throw new Error("Beta CSP line is too long");
  lines[index] = rebuilt;
  return lines.join(eol);
}

/**
 * Mark the built index.html root so the client enables the beta-only source.
 */
export function withTuxiaobeiDocument(html) {
  if (typeof html !== "string") throw new TypeError("Invalid HTML content");
  const roots = [...html.matchAll(/<html\b[^>]*>/gi)];
  if (roots.length !== 1) throw new Error("Expected one html root for tuxiaobei");
  const [root] = roots;
  if (/\bdata-tuxiaobei\b/i.test(root[0])) {
    throw new Error("Unexpected existing tuxiaobei marker");
  }
  const tagged = root[0].replace(/\s*>$/, ' data-tuxiaobei="1">');
  return html.slice(0, root.index) + tagged + html.slice(root.index + root[0].length);
}

/**
 * Keep pilot-modified scripts out of an already-active normal Service Worker's
 * stale-while-revalidate cache. The pilot SW itself may still pre-cache them.
 */
export function withDirectPilotCacheIsolation(headers) {
  if (typeof headers !== "string") throw new TypeError("Invalid headers content");
  if (/(?:^|\n)\s*\/assets\/(?:app|direct-pilot)\.js\s*(?:\n|$)/.test(headers)) {
    throw new Error("Unexpected existing direct pilot script cache rule");
  }
  const separator = headers.endsWith("\n") ? "\n" : "\n\n";
  return (
    headers +
    separator +
    "/assets/app.js\n  Cache-Control: no-store\n\n" +
    "/assets/direct-pilot.js\n  Cache-Control: no-store\n"
  );
}

/**
 * Give the pilot Service Worker a child cache namespace under mytv-shell-.
 * The pilot only cleans its own namespace, while a later normal activation
 * still removes every mytv-shell-* cache other than the current normal cache.
 * A content-derived revision keeps successive pilot builds in fresh caches.
 */
export function withDirectPilotServiceWorker(source, revision = "pilot") {
  if (typeof source !== "string") throw new TypeError("Invalid Service Worker source");
  if (typeof revision !== "string" || !/^[a-z0-9-]{1,64}$/.test(revision)) {
    throw new Error("Invalid direct pilot Service Worker revision");
  }
  if (source.split(NORMAL_SW_CACHE_PREFIX).length !== 2) {
    throw new Error("Unexpected Service Worker cache prefix");
  }
  if (source.split(NORMAL_SHELL_CACHE_ASSIGNMENT).length !== 2) {
    throw new Error("Unexpected Service Worker shell cache assignment");
  }
  let pilot = source.replace(NORMAL_SW_CACHE_PREFIX, PILOT_SW_CACHE_PREFIX);
  pilot = pilot.replace(
    NORMAL_SHELL_CACHE_ASSIGNMENT,
    `const SHELL_CACHE = CACHE_PREFIX + 'v' + PWA_VERSION + '-${revision}';`,
  );
  if (pilot.split(DIRECT_PILOT_SHELL_ASSET).length !== 2) {
    throw new Error("Unexpected Service Worker shell assets");
  }
  pilot = pilot.replace(
    DIRECT_PILOT_SHELL_ASSET,
    DIRECT_PILOT_SHELL_ASSET + "  '/assets/direct-pilot.js',\n",
  );
  if (!pilot.includes("pathname.startsWith('/api/')")) {
    throw new Error("Service Worker private API bypass is missing");
  }
  return pilot;
}

/**
 * Resolve exact media origins from PILOT_REAL_LIVE_PINS plus the current
 * pinned default source. Any pin drift fails the pilot build without printing
 * addresses or inserting new literals into source files.
 */
export async function resolvePilotMediaOrigins(rootDir = root) {
  const pinModule = path.join(rootDir, "src", "worker", "lib", "pilot-real-live.ts");
  const entry = `
import { PILOT_REAL_LIVE_PINS, resolvePilotRealLiveEntry } from ${JSON.stringify(pinModule)};
export async function collectPilotOrigins() {
  const origins = [];
  for (const pin of PILOT_REAL_LIVE_PINS) {
    const resolved = await resolvePilotRealLiveEntry(pin.itemId);
    if (!resolved.ok) throw new Error("Direct pilot pin rejected: " + resolved.reason);
    origins.push(resolved.entry.mediaOrigin);
  }
  return origins;
}
`;
  const result = await build({
    stdin: {
      contents: entry,
      resolveDir: rootDir,
      sourcefile: "direct-pilot-pins.ts",
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "silent",
  });
  const output = result.outputFiles?.[0]?.text;
  if (!output) throw new Error("Direct pilot pin resolution failed");
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(output).toString("base64")}`;
  const module = await import(moduleUrl);
  if (typeof module.collectPilotOrigins !== "function") {
    throw new Error("Direct pilot pin resolver missing");
  }
  const resolved = await module.collectPilotOrigins();
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error("Direct pilot pin table is empty");
  }
  return [...new Set(resolved.map(normalizePilotOrigin))].sort();
}

export function parseBuildArgs(argv) {
  const allowed = new Set(["--beta", "--direct-pilot"]);
  for (const arg of argv) {
    if (!allowed.has(arg)) throw new Error(`Unknown build option: ${arg}`);
  }
  const beta = argv.includes("--beta");
  const directPilot = argv.includes("--direct-pilot");
  if (directPilot && !beta) throw new Error("--direct-pilot requires --beta");
  return { beta, directPilot };
}

export async function buildPages({
  rootDir = root,
  beta = false,
  directPilot = false,
  env = process.env,
} = {}) {
  if (directPilot && !beta) throw new Error("--direct-pilot requires --beta");
  if (env.CF_PAGES_BRANCH === "dev" && !beta) {
    throw new Error("Use build:pages:beta for the dev branch");
  }

  const outDir = path.join(rootDir, "dist", directPilot ? "pages-pilot" : "pages");
  const tuxiaobeiEnabled = beta && !directPilot;
  const pilotOrigins = directPilot ? await resolvePilotMediaOrigins(rootDir) : null;

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(path.join(rootDir, "public"), outDir, { recursive: true });

  if (tuxiaobeiEnabled) {
    const indexFile = path.join(outDir, "index.html");
    const html = await readFile(indexFile, "utf8");
    await writeFile(indexFile, withTuxiaobeiDocument(html));
  }

  // Direct playback needs explicit origins for both HLS fetches and native media.
  if (directPilot || beta || env.HGHUB_MEDIA_HOSTS) {
    const filename = path.join(outDir, "_headers");
    const headers = await readFile(filename, "utf8");
    let updated;
    if (directPilot) {
      updated = withDirectPilotCacheIsolation(
        withDirectPilotMediaOrigins(withBetaMediaHosts(headers), pilotOrigins),
      );
    } else if (beta) {
      updated = withTuxiaobeiMediaOrigin(withBetaMediaHosts(headers));
    } else {
      updated = withHghubMediaHosts(headers, env.HGHUB_MEDIA_HOSTS);
    }
    await writeFile(filename, updated);
  }

  if (directPilot) {
    const clientFile = path.join(outDir, "assets", "direct-pilot.js");
    await build({
      entryPoints: [path.join(rootDir, "src", "client", "direct-pilot.js")],
      outfile: clientFile,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: true,
      legalComments: "none",
      logLevel: "info",
    });
    const clientSource = await readFile(clientFile, "utf8");

    const appFile = path.join(outDir, "assets", "app.js");
    const appSource = await readFile(appFile, "utf8");
    const separator = appSource.endsWith("\n") ? "" : "\n";
    const pilotAppSource = `${appSource}${separator}${DIRECT_PILOT_APP_BOOTSTRAP}`;
    await writeFile(appFile, pilotAppSource);

    const revision = createHash("sha256")
      .update(pilotAppSource)
      .update("\0")
      .update(clientSource)
      .digest("hex")
      .slice(0, 16);
    const swFile = path.join(outDir, "sw.js");
    const swSource = await readFile(swFile, "utf8");
    await writeFile(swFile, withDirectPilotServiceWorker(swSource, revision));
  }

  await build({
    entryPoints: [
      path.join(rootDir, "src", "worker", directPilot ? "index-pilot.ts" : "index.ts"),
    ],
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
    define: {
      __MYTV_TUXIAOBEI__: JSON.stringify(tuxiaobeiEnabled),
    },
  });

  console.log(`Pages output ready: ${path.relative(rootDir, outDir)}/`);
  return outDir;
}

const invokedAsScript =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedAsScript) {
  const options = parseBuildArgs(process.argv.slice(2));
  await buildPages(options);
}
