#!/usr/bin/env node
/**
 * Static inventory for seven public HGhub plugin repositories.
 *
 * Scope:
 *   - fixed raw.githubusercontent.com commit snapshots only;
 *   - read-only GET of manifests, JavaScript text, README and small metadata;
 *   - never imports, evaluates, or executes third-party plugin source;
 *   - never fetches media, probes sites, or writes snapshots into the repo.
 *
 * Usage:
 *   node scripts/audit-seven-repos.mjs [--json] [--no-license] [--help]
 */

import crypto from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import {
  tokenize,
  computeDepths,
  analyzeModuleStructure,
  findMetaLiteral,
  collectHgApis,
  collectHeaderUsage,
  collectCapabilities,
} from "./audit-hpp-compatibility.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 20_000;
const OPTIONAL_FETCH_TIMEOUT_MS = 8_000;
const FETCH_RETRIES = 2;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_RUNTIME_CODE_BYTES = 256 * 1024;

export const REPOS = Object.freeze([
  {
    fullName: "Beihaisir/HGhub-plugins",
    commit: "5b662d7322c1fb1dec62e143c17fb90d32377ea0",
    manifestPath: "manifest.json",
    manifestFormat: "plugins-object",
    samples: ["plugins/yandex.js"],
  },
  {
    fullName: "davncl-star/hghub-hongguo-plugins",
    commit: "dfe37a21f9b3827344f7e6a5c88b741912a488b7",
    manifestPath: "dist/manifest.json",
    manifestFormat: "plugins-object",
    packagePaths: ["package.json"],
    samples: ["dist/hongguo.js", "dist/4kav.js"],
  },
  {
    fullName: "leizhicheng00000/hghub-multi-source",
    commit: "0bb7c1110f717d8b20f47fd0e0b4e619173ae4f3",
    manifestPath: "plugins/_index.json",
    manifestFormat: "index-array",
    samples: ["plugins/4kav.js", "plugins/huangguo.js"],
  },
  {
    fullName: "leohenshuai/hghub-plugins",
    commit: "620b205c04f917ac152e9cc22f0e907d807bd17c",
    manifestPath: "manifest.json",
    manifestFormat: "plugins-object",
    samples: ["plugins/91porn.js"],
  },
  {
    fullName: "poisonhs/HGhub-Plugin",
    commit: "e31f5e6c8786775edebc39b1035a2ddddb7043c2",
    manifestPath: "manifest/manifest.json",
    manifestFormat: "plugins-object",
    samples: ["plugins/auete.source.js", "plugins/yeguo.source.js"],
  },
  {
    fullName: "Rensr0/hghub-plugins",
    commit: "6a5659aa738acef1cadfc2b6cff6c65eecef8deb",
    manifestPath: "manifest.json",
    manifestFormat: "plugins-object",
    packagePaths: ["plugins/hhkan/package.json"],
    samples: ["plugins/101movies/101movies.js", "plugins/hhkan/hhkan.js"],
  },
  {
    fullName: "skfunghk/hghub-plugins",
    commit: "6ddcba2ac9a0d159ecf8833a0424a17480d094ea",
    manifestPath: "manifest.json",
    manifestFormat: "plugins-object",
    samples: ["plugins/anime1.source.js", "plugins/javtiful.source.js"],
  },
]);

const LICENSE_CANDIDATES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING", "COPYING.md"];
const REQUEST_HEADER_ALLOWLIST = new Set(["accept", "content-type"]);
const FETCH_OPTION_ALLOWLIST = new Set([
  "url", "method", "headers", "body", "responseType", "timeoutMs", "signal",
  "cache", "retry", "maxBytes",
]);
const HTTP_METHOD_ALLOWLIST = new Set(["GET", "HEAD", "POST"]);
const RESPONSE_TYPE_ALLOWLIST = new Set(["json", "text", "arrayBuffer"]);
const SUPPORTED_HG_APIS = new Set([
  "hg.storage", "hg.storage.set", "hg.storage.get", "hg.storage.delete", "hg.storage.keys", "hg.storage.clear",
  "hg.settings", "hg.settings.get", "hg.settings.getAll",
  "hg.codec", "hg.codec.utf8Encode", "hg.codec.utf8Decode",
  "hg.codec.base64Encode", "hg.codec.base64Decode",
  "hg.codec.hexEncode", "hg.codec.hexDecode",
  "hg.http", "hg.http.fetch", "hg.html", "hg.html.parse",
  "hg.PluginError", "hg.endpoint", "hg.endpoint.current", "hg.endpoint.url",
  "hg.log", "hg.log.debug", "hg.log.info", "hg.log.warn", "hg.log.error",
]);

function parseArgs(argv) {
  const args = { json: false, license: true };
  for (const arg of argv) {
    if (arg === "--json") args.json = true;
    else if (arg === "--no-license") args.license = false;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/audit-seven-repos.mjs [--json] [--no-license]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function bytesOf(text) {
  return Buffer.byteLength(text, "utf8");
}

function encodePath(repoPath) {
  return repoPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function rawUrl(repo, repoPath) {
  return `https://raw.githubusercontent.com/${repo.fullName}/${repo.commit}/${encodePath(repoPath)}`;
}

function normalizeRepoPath(fromPath, relative) {
  const base = path.posix.dirname(fromPath);
  const joined = path.posix.normalize(path.posix.join(base, relative));
  if (!joined || joined === "." || joined.startsWith("../") || joined.includes("/../")) {
    throw new Error(`Invalid repo-relative path: ${relative}`);
  }
  return joined.replace(/^\.\//, "");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchPinnedText(repo, repoPath, { optional = false } = {}) {
  const url = rawUrl(repo, repoPath);
  const attempts = optional ? 1 : FETCH_RETRIES;
  const timeoutMs = optional ? OPTIONAL_FETCH_TIMEOUT_MS : FETCH_TIMEOUT_MS;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "accept": "text/plain, application/json, application/javascript;q=0.9, */*;q=0.2",
          "user-agent": "mytv-hpp-static-audit/0.9.5",
        },
      });
      if (optional && response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_TEXT_BYTES) throw new Error(`exceeds ${MAX_TEXT_BYTES} byte static audit bound`);
      const text = await response.text();
      if (bytesOf(text) > MAX_TEXT_BYTES) throw new Error(`exceeds ${MAX_TEXT_BYTES} byte static audit bound`);
      return text;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await sleep(350 * (attempt + 1));
    }
  }
  throw new Error(`${repo.fullName}@${repo.commit.slice(0, 8)}:${repoPath}: ${lastError?.message ?? lastError}`);
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

async function loadStaticRuntimeParser() {
  const result = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [path.join(REPO_ROOT, "src/worker/lib/hpp-meta.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
    logLevel: "silent",
  });
  const encoded = Buffer.from(result.outputFiles[0].text, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

function normalizeManifest(repo, raw) {
  const parsed = JSON.parse(raw);
  const rows = repo.manifestFormat === "index-array" ? parsed : parsed?.plugins;
  if (!Array.isArray(rows)) throw new Error(`${repo.manifestPath}: expected an array${repo.manifestFormat === "index-array" ? "" : " at .plugins"}`);
  return rows.map((row, index) => {
    if (!row || typeof row !== "object") throw new Error(`${repo.manifestPath}[${index}]: invalid entry`);
    const rawUrlValue = repo.manifestFormat === "index-array" ? row.file : row.url;
    if (typeof rawUrlValue !== "string" || !rawUrlValue) {
      throw new Error(`${repo.manifestPath}[${index}]: missing ${repo.manifestFormat === "index-array" ? "file" : "url"}`);
    }
    return {
      id: typeof row.id === "string" ? row.id : `#${index + 1}`,
      name: typeof row.name === "string" ? row.name : null,
      version: typeof row.version === "string" ? row.version : null,
      manifestMature: typeof row.mature === "boolean" ? row.mature : null,
      manifestEnabled: typeof row.enabled === "boolean" ? row.enabled : null,
      manifestBytes: Number.isInteger(row.bytes) ? row.bytes : null,
      path: normalizeRepoPath(repo.manifestPath, rawUrlValue),
    };
  });
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => typeof item === "string" ? item : JSON.stringify(item));
}

function parseRequires(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => {
    if (item && typeof item === "object") return `${item.type ?? "?"}:${item.name ?? "?"}`;
    return String(item);
  });
}

function riskApi(api) {
  if (api === "hg.endpoint.url") return "exposed-unavailable";
  if (api === "hg.endpoint.current" || api.startsWith("hg.endpoint.current.")) return "supported";
  if (SUPPORTED_HG_APIS.has(api)) return "supported";
  return "missing";
}

function rootApi(api) {
  if (api.startsWith("hg.codec")) return "hg.codec";
  if (api.startsWith("hg.http")) return "hg.http";
  if (api.startsWith("hg.html")) return "hg.html";
  if (api.startsWith("hg.endpoint")) return "hg.endpoint";
  if (api.startsWith("hg.log")) return "hg.log";
  if (api.startsWith("hg.")) return api.split(".").slice(0, 2).join(".");
  return api;
}

function groupHasMethod(tokens, group, method) {
  const collectObjectKeys = (openIndex) => {
    const keys = [];
    let depth = 0;
    for (let i = openIndex; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t.kind === "punct" && ["{", "(", "["].includes(t.value)) { depth += 1; continue; }
      if (t.kind === "punct" && ["}", ")", "]"].includes(t.value)) { depth -= 1; if (depth <= 0) break; continue; }
      if (depth !== 1) continue;
      const prev = tokens[i - 1];
      if (!(prev?.kind === "punct" && ["{", ","].includes(prev.value))) continue;
      if (!["word", "string", "number"].includes(t.kind)) continue;
      const next = tokens[i + 1];
      if (next?.kind === "punct" && [":", "("].includes(next.value)) keys.push(String(t.value));
    }
    return keys;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind !== "word" || tokens[i].value !== group) continue;
    if (!(tokens[i + 1]?.kind === "punct" && [":", "="].includes(tokens[i + 1].value))) continue;
    if (!(tokens[i + 2]?.kind === "punct" && tokens[i + 2].value === "{")) continue;
    if (collectObjectKeys(i + 2).includes(method)) return true;
    let depth = 0;
    let end = i + 2;
    for (; end < tokens.length; end += 1) {
      const t = tokens[end];
      if (t.kind === "punct" && ["{", "(", "["].includes(t.value)) depth += 1;
      else if (t.kind === "punct" && ["}", ")", "]"].includes(t.value)) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    for (let k = i + 3; k < end; k += 1) {
      if (tokens[k].kind !== "word" || tokens[k].value !== method) continue;
      const next = tokens[k + 1];
      if (next?.kind === "punct" && [":", "("].includes(next.value)) return true;
    }
  }
  return false;
}

function collectExtendedCapabilities(tokens, depth) {
  return {
    ...collectCapabilities(tokens, depth),
    homeSections: groupHasMethod(tokens, "home", "getSections"),
    catalogCategories: groupHasMethod(tokens, "catalog", "getCategories"),
    catalogList: groupHasMethod(tokens, "catalog", "list"),
    endpointsList: groupHasMethod(tokens, "endpoints", "list"),
    transformResource: tokens.some(token => token.kind === "word" && token.value === "transformResource"),
  };
}

function findInsecureHttpLiterals(tokens) {
  const found = new Set();
  for (const token of tokens) {
    if (!["string", "template"].includes(token.kind)) continue;
    for (const match of String(token.value ?? "").matchAll(/http:\/\/[^\s'"`<>]+/g)) found.add(match[0]);
  }
  return [...found].slice(0, 8);
}

function findSourceLicense(source, meta) {
  const found = [];
  if (meta && typeof meta === "object") {
    for (const key of ["license", "licence", "spdx", "copyright"]) {
      if (meta[key] !== undefined) found.push(`meta.${key}=${JSON.stringify(meta[key])}`);
    }
  }
  for (const line of source.split(/\r?\n/).slice(0, 80)) {
    if (!/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    if (/licen[cs]e|spdx|copyright|©|版权|许可|授权/i.test(line)) {
      found.push(`header:${line.trim().slice(0, 100)}`);
    }
  }
  return found.length ? [...new Set(found)] : ["未声明"];
}

function classifyGrade(meta) {
  if (!meta || typeof meta !== "object") return "unparsed";
  if (!Object.hasOwn(meta, "mature")) return "missing";
  if (meta.mature === false) return "normal";
  if (meta.mature === true) return "adult";
  return "invalid";
}

function classifyProtocol(meta) {
  if (!meta || typeof meta !== "object" || !Object.hasOwn(meta, "protocol")) return "missing-or-unparsed";
  return meta.protocol === 1 ? "protocol-1" : "other";
}

function classifyAdmission({ sourceBytes, moduleInfo, meta, grade, parserError, parserMeta }) {
  if (parserMeta) {
    return parserMeta.mature === false
      ? { admitted: true, category: "admitted-normal", detail: "通过严格静态准入，且为普通分级" }
      : { admitted: false, category: "adult-declared", detail: "严格模块结构通过，但源码声明成熟/成人分级，MyTV 安装入口拒绝" };
  }
  const message = parserError?.message ?? String(parserError ?? "unknown parser error");
  if (sourceBytes > MAX_RUNTIME_CODE_BYTES) return { admitted: false, category: "code-too-large", detail: message };
  if (!meta || typeof meta !== "object" || meta["[dynamic]"] !== undefined || meta["..."] !== undefined) {
    return { admitted: false, category: "meta-not-static-literal", detail: message };
  }
  if (/HPP 模块结构不符合受限声明契约/.test(message) || !moduleInfo.allowed) {
    return { admitted: false, category: "module-structure", detail: message };
  }
  if (grade === "missing" || grade === "invalid") return { admitted: false, category: "missing-or-invalid-mature", detail: message };
  if (meta.protocol !== 1) return { admitted: false, category: "protocol-not-1", detail: message };
  if (/meta\.id|meta\.name|meta\.version/.test(message)) return { admitted: false, category: "meta-field-invalid", detail: message };
  return { admitted: false, category: "strict-rejected", detail: message };
}

function analyzeSource(source, entry, parser) {
  const tokens = tokenize(source);
  const depth = computeDepths(tokens);
  const moduleInfo = analyzeModuleStructure(tokens, depth);
  let metaLiteral = null;
  let metaParseError = null;
  try {
    metaLiteral = findMetaLiteral(tokens, depth);
  } catch (error) {
    metaParseError = error?.message ?? String(error);
  }
  const sourceMeta = metaLiteral?.value && typeof metaLiteral.value === "object" ? metaLiteral.value : null;
  const metaRange = metaLiteral ? { start: metaLiteral.start, end: metaLiteral.end } : null;
  const grade = classifyGrade(sourceMeta);
  const protocol = classifyProtocol(sourceMeta);
  const hgApis = collectHgApis(tokens);
  const headerUsage = collectHeaderUsage(tokens, metaRange);
  const capabilities = collectExtendedCapabilities(tokens, depth);
  const insecureHttpLiterals = findInsecureHttpLiterals(tokens);
  const features = stringList(sourceMeta?.features);
  const requires = parseRequires(sourceMeta?.requires);
  const defaultHeaders = sourceMeta?.defaultHeaders && typeof sourceMeta.defaultHeaders === "object" && !Array.isArray(sourceMeta.defaultHeaders)
    ? Object.keys(sourceMeta.defaultHeaders)
    : [];
  const sourceBytes = bytesOf(source);

  let parserMeta = null;
  let parserError = null;
  if (sourceBytes > MAX_RUNTIME_CODE_BYTES) {
    parserError = new Error(`HPP plugin code exceeds ${MAX_RUNTIME_CODE_BYTES} bytes`);
  } else {
    try {
      parserMeta = parser.readHppRuntimeMeta(source);
    } catch (error) {
      parserError = error;
    }
  }
  let admission = classifyAdmission({ sourceBytes, moduleInfo, meta: sourceMeta, grade, parserError, parserMeta });
  if (grade === "missing" && !parserMeta) {
    try {
      const parsed = parser.readHppReviewMeta(source);
      if (parsed.mature === undefined && bytesOf(source)+13<=MAX_RUNTIME_CODE_BYTES) {
        admission={admitted:false,category:"pending-review",detail:"缺少分级，须管理员逐项复核"};
      }
    } catch { /* structural rejection */ }
  }
  if (entry.manifestMature === true && grade !== "adult") {
    admission={admitted:false,category:"manifest-restricted",detail:"清单声明成人，禁止转为普通插件"};
  }
  const apiRisks = hgApis.map(api => ({ api, risk: riskApi(api) }));
  const hintBlockers = [];
  if (apiRisks.some(item => item.risk === "missing")) {
    hintBlockers.push(`宿主接口:${[...new Set(apiRisks.filter(item => item.risk === "missing").map(item => rootApi(item.api)))].join("+")}`);
  }
  if (apiRisks.some(item => item.risk === "exposed-unavailable")) hintBlockers.push("hg.endpoint.url:恒抛UNSUPPORTED");
  if (headerUsage.disallowedHeaders.length) hintBlockers.push(`请求头:${headerUsage.disallowedHeaders.join("+")}`);
  if (headerUsage.disallowedMethods.length) hintBlockers.push(`方法:${headerUsage.disallowedMethods.join("+")}`);
  if (headerUsage.disallowedResponseTypes.length) hintBlockers.push(`响应类型:${headerUsage.disallowedResponseTypes.join("+")}`);
  if (headerUsage.disallowedFetchOptions.length) hintBlockers.push(`fetch选项:${headerUsage.disallowedFetchOptions.join("+")}`);
  if (insecureHttpLiterals.length && sourceMeta?.allowInsecureHttp !== true) hintBlockers.push("HTTP字面量未声明allowInsecureHttp");
  if (features.includes("webview")) hintBlockers.push("声明feature:webview");
  if (capabilities.transformResource || features.includes("transform.segment")) hintBlockers.push("transformResource/分片变换未在本工作树实现");
  if (requires.length) hintBlockers.push(`声明requires:${requires.join("+")}`);
  if (entry.id !== sourceMeta?.id) hintBlockers.push("清单/源码ID不一致");
  if (entry.version !== sourceMeta?.version) hintBlockers.push("清单/源码版本不一致");
  if (entry.name !== sourceMeta?.name) hintBlockers.push("清单/源码名称不一致");
  if (entry.manifestMature !== null && typeof sourceMeta?.mature === "boolean" && entry.manifestMature !== sourceMeta.mature) {
    hintBlockers.push("清单/源码分级不一致");
  }

  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    manifestMature: entry.manifestMature,
    manifestEnabled: entry.manifestEnabled,
    manifestBytes: entry.manifestBytes,
    path: entry.path,
    bytes: sourceBytes,
    sha256: sha256(source),
    grade,
    protocol,
    metaParseError,
    sourceMeta: {
      id: sourceMeta?.id ?? null,
      name: sourceMeta?.name ?? null,
      version: sourceMeta?.version ?? null,
      protocol: sourceMeta?.protocol ?? null,
      mature: typeof sourceMeta?.mature === "boolean" ? sourceMeta.mature : null,
      kind: sourceMeta?.kind ?? null,
      author: sourceMeta?.author ?? null,
      homepage: sourceMeta?.homepage ?? null,
      license: sourceMeta?.license ?? sourceMeta?.licence ?? sourceMeta?.spdx ?? null,
      allowInsecureHttp: sourceMeta?.allowInsecureHttp ?? null,
      features,
      requires,
      linkDomainsCount: stringList(sourceMeta?.linkDomains).length,
      defaultHeaders,
      settingsCount: Array.isArray(sourceMeta?.settings) ? sourceMeta.settings.length : 0,
      transforms: sourceMeta?.transforms ?? null,
    },
    module: {
      allowedLoose: moduleInfo.allowed,
      defaultKind: moduleInfo.defaultKind,
      staticConsts: moduleInfo.staticConsts.length,
      dynamicConsts: moduleInfo.dynamicConsts,
      blockedTopLevel: moduleInfo.blockedTopLevel,
    },
    strictAdmittedModule: Boolean(parserMeta),
    admission,
    capabilities,
    hgApis,
    apiRisks,
    headerUsage,
    insecureHttpLiterals,
    hintBlockers: [...new Set(hintBlockers)],
    sourceLicense: findSourceLicense(source, sourceMeta),
  };
}

function addCount(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedObject(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function summarizeRepo(repo, manifestRaw, entries, missing) {
  const grades = new Map();
  const protocols = new Map();
  const admission = new Map();
  const defaultKinds = new Map();
  const missingApiRoots = new Map();
  const disallowedHeaders = new Map();
  const disallowedOptions = new Map();
  const features = new Map();
  const requires = new Map();
  const capabilities = new Map();
  const sourceLicenses = new Map();
  const complete = entries.filter(entry => !entry.fetchError);
  for (const entry of entries) {
    if (entry.fetchError) continue;
    addCount(grades, entry.grade);
    addCount(protocols, entry.protocol);
    addCount(admission, entry.admission.category);
    addCount(defaultKinds, entry.module.defaultKind);
    for (const root of new Set(entry.apiRisks.filter(item => item.risk === "missing").map(item => rootApi(item.api)))) {
      addCount(missingApiRoots, root);
    }
    for (const header of entry.headerUsage.disallowedHeaders) addCount(disallowedHeaders, header);
    for (const option of entry.headerUsage.disallowedFetchOptions) addCount(disallowedOptions, option);
    for (const feature of entry.sourceMeta.features) addCount(features, feature);
    for (const requirement of entry.sourceMeta.requires) addCount(requires, requirement);
    for (const [name, value] of Object.entries(entry.capabilities)) if (value) addCount(capabilities, name);
    for (const license of entry.sourceLicense) addCount(sourceLicenses, license);
  }
  return {
    repo: repo.fullName,
    commit: repo.commit,
    manifestPath: repo.manifestPath,
    manifestName: manifestRaw?.name ?? null,
    manifestCount: entries.length,
    fetchedCount: complete.length,
    missingCount: missing.length,
    missing,
    gradeCounts: sortedObject(grades),
    protocolCounts: sortedObject(protocols),
    admissionCounts: sortedObject(admission),
    strictModulePassCount: complete.filter(entry => entry.strictAdmittedModule).length,
    installableNormalCount: complete.filter(entry => entry.admission.category === "admitted-normal").length,
    defaultKinds: sortedObject(defaultKinds),
    missingApiRoots: sortedObject(missingApiRoots),
    disallowedHeaders: sortedObject(disallowedHeaders),
    disallowedFetchOptions: sortedObject(disallowedOptions),
    declaredFeatures: sortedObject(features),
    declaredRequires: sortedObject(requires),
    capabilities: sortedObject(capabilities),
    sourceLicenses: sortedObject(sourceLicenses),
  };
}

function detectLicenseLabel(text) {
  if (!text) return null;
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,200}Version 3/i.test(text)) return "GPL-3.0";
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,200}Version 2/i.test(text)) return "GPL-2.0";
  if (/Apache License[\s\S]{0,120}Version 2\.0/i.test(text)) return "Apache-2.0";
  if (/MIT License/i.test(text)) return "MIT";
  return "custom-or-unrecognized";
}

async function inspectRepositoryMetadata(repo) {
  const errors = [];
  const readmeTask = fetchPinnedText(repo, "README.md", { optional: true })
    .then(text => ({ text, error: null }))
    .catch(error => ({ text: null, error: error?.message ?? String(error) }));
  const licenseTasks = LICENSE_CANDIDATES.map(candidate => fetchPinnedText(repo, candidate, { optional: true })
    .then(text => ({ path: candidate, text, error: null }))
    .catch(error => ({ path: candidate, text: null, error: error?.message ?? String(error) })));
  const packageTasks = (repo.packagePaths ?? []).map(packagePath => fetchPinnedText(repo, packagePath, { optional: true })
    .then(text => ({ path: packagePath, text, error: null }))
    .catch(error => ({ path: packagePath, text: null, error: error?.message ?? String(error) })));
  const [readmeResult, licenseResults, packageResults] = await Promise.all([
    readmeTask,
    Promise.all(licenseTasks),
    Promise.all(packageTasks),
  ]);
  const licenseFiles = [];
  for (const result of licenseResults) {
    if (result.error) errors.push({ path: result.path, optional: true, error: result.error });
    if (result.text !== null && result.text !== undefined) {
      licenseFiles.push({ path: result.path, bytes: bytesOf(result.text), label: detectLicenseLabel(result.text) });
    }
  }
  const packages = [];
  for (const result of packageResults) {
    if (result.error) {
      errors.push({ path: result.path, optional: true, error: result.error });
      continue;
    }
    if (result.text === null || result.text === undefined) continue;
    try {
      const parsed = JSON.parse(result.text);
      packages.push({
        path: result.path,
        name: parsed.name ?? null,
        version: parsed.version ?? null,
        license: parsed.license ?? null,
        dependencies: parsed.dependencies ?? {},
        devDependencies: parsed.devDependencies ?? {},
      });
    } catch {
      packages.push({ path: result.path, error: "invalid JSON" });
    }
  }
  if (readmeResult.error) errors.push({ path: "README.md", optional: true, error: readmeResult.error });
  const readme = readmeResult.text;
  const restrictionLines = readme
    ? readme.split(/\r?\n/).filter(line => /禁止|严禁|免责声明|仅供个人|commercial|license|许可|copyright/i.test(line)).slice(0, 5)
    : [];
  const licenseLabels = new Set();
  for (const item of licenseFiles) if (item.label) licenseLabels.add(item.label);
  for (const item of packages) if (typeof item.license === "string" && item.license) licenseLabels.add(item.license);
  return {
    licenseFiles,
    packages,
    licenseLabels: [...licenseLabels].sort(),
    readmePresent: readme !== null,
    readmeRestrictionHintCount: restrictionLines.length,
    readmeRestrictionLines: restrictionLines.map(line => line.trim().slice(0, 180)),
    errors,
  };
}

async function auditRepo(repo, parser, includeLicense) {
  let manifestRaw = null;
  let manifestText = null;
  let manifestError = null;
  try {
    manifestText = await fetchPinnedText(repo, repo.manifestPath);
    manifestRaw = JSON.parse(manifestText);
  } catch (error) {
    manifestError = error?.message ?? String(error);
  }
  if (manifestError) {
    return {
      ...summarizeRepo(repo, null, [], []),
      manifestError,
      manifestSha256: null,
      entries: [],
      samples: [],
      metadata: includeLicense ? await inspectRepositoryMetadata(repo) : null,
    };
  }
  let manifestEntries;
  try {
    manifestEntries = normalizeManifest(repo, manifestText);
  } catch (error) {
    const message = error?.message ?? String(error);
    return {
      ...summarizeRepo(repo, manifestRaw, [], []),
      manifestError: message,
      manifestSha256: sha256(manifestText),
      entries: [],
      samples: [],
      metadata: includeLicense ? await inspectRepositoryMetadata(repo) : null,
    };
  }
  const fetched = await mapConcurrent(manifestEntries, FETCH_CONCURRENCY, async (entry) => {
    try {
      const source = await fetchPinnedText(repo, entry.path);
      return { ...entry, source, fetchError: null };
    } catch (error) {
      return { ...entry, source: null, fetchError: error?.message ?? String(error) };
    }
  });
  const entries = fetched.map(({ source, ...entry }) => {
    if (entry.fetchError) return entry;
    try {
      return { ...entry, ...analyzeSource(source, entry, parser), fetchError: null };
    } catch (error) {
      return { ...entry, fetchError: `analysis error: ${error?.message ?? String(error)}`, bytes: bytesOf(source) };
    }
  });
  const missing = entries.filter(entry => entry.fetchError).map(entry => ({
    id: entry.id,
    path: entry.path,
    error: entry.fetchError,
  }));
  const samplePaths = new Set(repo.samples ?? []);
  const samples = entries.filter(entry => !entry.fetchError && samplePaths.has(entry.path));
  return {
    ...summarizeRepo(repo, manifestRaw, entries, missing),
    manifestError: null,
    manifestSha256: sha256(manifestText),
    manifestBytes: bytesOf(manifestText),
    manifestDescription: manifestRaw?.description ?? null,
    entryIds: manifestEntries.map(entry => entry.id),
    entries,
    samples,
    metadata: includeLicense ? await inspectRepositoryMetadata(repo) : null,
  };
}

function aggregate(repos) {
  const totals = {
    repos: repos.length,
    manifestEntries: 0,
    fetchedEntries: 0,
    missingEntries: 0,
    repoManifestErrors: 0,
    grades: new Map(),
    admission: new Map(),
    missingApiRoots: new Map(),
    disallowedHeaders: new Map(),
    disallowedFetchOptions: new Map(),
    declaredFeatures: new Map(),
    declaredRequires: new Map(),
  };
  for (const repo of repos) {
    if (repo.manifestError) totals.repoManifestErrors += 1;
    totals.manifestEntries += repo.manifestCount ?? 0;
    totals.fetchedEntries += repo.fetchedCount ?? 0;
    totals.missingEntries += repo.missingCount ?? 0;
    for (const [k, v] of Object.entries(repo.gradeCounts ?? {})) totals.grades.set(k, (totals.grades.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.admissionCounts ?? {})) totals.admission.set(k, (totals.admission.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.missingApiRoots ?? {})) totals.missingApiRoots.set(k, (totals.missingApiRoots.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.disallowedHeaders ?? {})) totals.disallowedHeaders.set(k, (totals.disallowedHeaders.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.disallowedFetchOptions ?? {})) totals.disallowedFetchOptions.set(k, (totals.disallowedFetchOptions.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.declaredFeatures ?? {})) totals.declaredFeatures.set(k, (totals.declaredFeatures.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(repo.declaredRequires ?? {})) totals.declaredRequires.set(k, (totals.declaredRequires.get(k) ?? 0) + v);
  }
  return {
    repos: totals.repos,
    manifestEntries: totals.manifestEntries,
    fetchedEntries: totals.fetchedEntries,
    missingEntries: totals.missingEntries,
    repoManifestErrors: totals.repoManifestErrors,
    grades: sortedObject(totals.grades),
    admission: sortedObject(totals.admission),
    missingApiRoots: sortedObject(totals.missingApiRoots),
    disallowedHeaders: sortedObject(totals.disallowedHeaders),
    disallowedFetchOptions: sortedObject(totals.disallowedFetchOptions),
    declaredFeatures: sortedObject(totals.declaredFeatures),
    declaredRequires: sortedObject(totals.declaredRequires),
  };
}

function fmtCounts(value) {
  const entries = Object.entries(value ?? {});
  return entries.length ? entries.map(([key, count]) => `${key}=${count}`).join("，") : "无";
}

function fmtPath(entry) {
  return `\`${entry.path}\``;
}

function formatMarkdown(report) {
  const lines = [];
  lines.push("# MyTV HPP 七库静态盘点（自动生成）");
  lines.push("");
  lines.push("> 仅读取固定提交的公开原文，不执行或导入第三方代码，不下载媒体、不探测站点。文本匹配为线索，严格准入以 `readHppRuntimeMeta` 为准。");
  lines.push("");
  lines.push("## 固定提交与分母");
  lines.push("");
  lines.push("| 仓库 | 固定提交 | 入口清单 | 清单条目/已取/缺失 | 普通/成人/未声明/非法/未解析 | 严格模块通过/可安装普通项 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const repo of report.repositories) {
    const g = repo.gradeCounts ?? {};
    const grade = `${g.normal ?? 0}/${g.adult ?? 0}/${g.missing ?? 0}/${g.invalid ?? 0}/${g.unparsed ?? 0}`;
    lines.push(`| ${repo.repo} | \`${repo.commit}\` | \`${repo.manifestPath}\` | ${repo.manifestCount}/${repo.fetchedCount}/${repo.missingCount} | ${grade} | ${repo.strictModulePassCount}/${repo.installableNormalCount} |`);
  }
  lines.push("");
  lines.push("## 仓库依赖与许可摘要");
  lines.push("");
  for (const repo of report.repositories) {
    lines.push(`### ${repo.repo}`);
    lines.push("");
    if (repo.manifestError) lines.push(`- 清单读取失败：${repo.manifestError}`);
    lines.push(`- 协议：${fmtCounts(repo.protocolCounts)}`);
    lines.push(`- 准入分类：${fmtCounts(repo.admissionCounts)}`);
    lines.push(`- 模块 default：${fmtCounts(repo.defaultKinds)}`);
    lines.push(`- 宿主缺口：${fmtCounts(repo.missingApiRoots)}`);
    lines.push(`- 受限请求头线索：${fmtCounts(repo.disallowedHeaders)}`);
    lines.push(`- 受限 fetch 选项线索：${fmtCounts(repo.disallowedFetchOptions)}`);
    lines.push(`- 声明 features：${fmtCounts(repo.declaredFeatures)}`);
    lines.push(`- 声明 requires：${fmtCounts(repo.declaredRequires)}`);
    lines.push(`- 能力命中：${fmtCounts(repo.capabilities)}`);
    if (repo.metadata) {
      const labels = repo.metadata.licenseLabels?.length ? repo.metadata.licenseLabels.join("、") : "未发现标准许可文件或 package license 字段";
      const metaErrors = repo.metadata.errors?.length ? `；可选元数据读取失败 ${repo.metadata.errors.length} 项` : "";
      lines.push(`- 许可：${labels}；根/分发 LICENSE 文件 ${repo.metadata.licenseFiles.length} 个；package ${repo.metadata.packages.length} 个${metaErrors}`);
    }
    if (repo.entryIds?.length) lines.push(`- 入口 ID：${repo.entryIds.join("、")}`);
    lines.push("");
  }
  lines.push("## 七库样本");
  lines.push("");
  lines.push("| 仓库 | 样本 | 字节 | 协议/分级 | 准入 | 模块结构 | S/D/P/H/C/E | 缺失接口 | 受限头/选项 | features/requires |");
  lines.push("| --- | --- | ---: | --- | --- | --- | --- | --- | --- | --- |");
  for (const repo of report.repositories) {
    for (const row of repo.samples ?? []) {
      const caps = `${row.capabilities.search ? "S" : "-"}${row.capabilities.getDetail ? "D" : "-"}${row.capabilities.resolvePlayback ? "P" : "-"}/${row.capabilities.homeSections ? "H" : "-"}${row.capabilities.catalogCategories || row.capabilities.catalogList ? "C" : "-"}/${row.capabilities.endpointsList ? "E" : "-"}`;
      const missingApis = [...new Set(row.apiRisks.filter(item => item.risk === "missing").map(item => rootApi(item.api)))].join("+") || "无";
      const headers = row.headerUsage.disallowedHeaders.join("+") || "无";
      const options = row.headerUsage.disallowedFetchOptions.join("+") || "无";
      const extra = [row.sourceMeta.features.length ? `features:${row.sourceMeta.features.join("+")}` : "", row.sourceMeta.requires.length ? `requires:${row.sourceMeta.requires.join("+")}` : ""].filter(Boolean).join(" / ") || "无";
      lines.push(`| ${repo.repo} | ${fmtPath(row)} | ${row.bytes} | ${row.protocol}/${row.grade} | ${row.admission.category} | ${row.module.defaultKind}; 动态 const ${row.module.dynamicConsts.length}; 顶层阻塞 ${row.module.blockedTopLevel.length} | ${caps} | ${missingApis} | ${headers} / ${options} | ${extra} |`);
    }
  }
  lines.push("");
  lines.push("## 缺失与样本分母");
  lines.push("");
  lines.push(`合计清单条目 ${report.totals.manifestEntries}，成功读取 ${report.totals.fetchedEntries}，缺失 ${report.totals.missingEntries}；清单失败仓库 ${report.totals.repoManifestErrors}。`);
  const missing = report.repositories.flatMap(repo => (repo.missing ?? []).map(item => `${repo.repo}:${item.path}: ${item.error}`));
  if (missing.length) for (const item of missing) lines.push(`- ${item}`);
  else lines.push("- 无缺失样本；分母为七库固定清单的全部 JS 条目。");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const parser = await loadStaticRuntimeParser();
  const repositories = [];
  for (const repo of REPOS) {
    process.stderr.write(`[audit] ${repo.fullName}@${repo.commit.slice(0, 8)} ...\n`);
    repositories.push(await auditRepo(repo, parser, args.license));
  }
  const report = {
    scope: "seven public HGhub plugin repositories, pinned raw text only, static audit only",
    boundaries: {
      executesPlugin: false,
      importsPlugin: false,
      fetchesMedia: false,
      probesSites: false,
      writesRepoSnapshot: false,
    },
    localContract: {
      runtimeModuleBytes: MAX_RUNTIME_CODE_BYTES,
      module: "readHppRuntimeMeta strict parser; normal install additionally requires meta.mature === false",
      hostHttpMethods: ["GET", "HEAD", "POST"],
      hostRequestHeaders: ["accept", "content-type"],
      hostFetchOptions: [...FETCH_OPTION_ALLOWLIST],
      hostApis: [...SUPPORTED_HG_APIS].sort(),
    },
    repositories,
    totals: aggregate(repositories),
  };
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(formatMarkdown(report));
  if (report.totals.repoManifestErrors > 0 || report.totals.missingEntries > 0) process.exitCode = 1;
}

export {
  normalizeManifest,
  classifyGrade,
  classifyProtocol,
  classifyAdmission,
  rootApi,
  riskApi,
  analyzeSource,
  inspectRepositoryMetadata,
  formatMarkdown,
  aggregate,
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
