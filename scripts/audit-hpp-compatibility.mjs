#!/usr/bin/env node
/**
 * Static HPP compatibility inventory for MyTV 0.9.5.
 *
 * This script never evaluates, imports, or executes plugin source. It:
 *   1. reads the local preview manifest;
 *   2. fetches the listed source text into memory (read-only HTTP GET);
 *   3. parses source as text/tokens and validates the module contract with
 *      MyTV's own `readHppRuntimeMeta` / `readHppMeta` static parsers;
 *   4. prints a deterministic JSON or Markdown inventory.
 *
 * Usage:
 *   node scripts/audit-hpp-compatibility.mjs [--manifest PATH] [--all] [--json]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import esbuild from "esbuild";

const REPO_ROOT = process.cwd();
const DEFAULT_MANIFEST = path.join(os.homedir(), "Desktop", "MyTV-HGhub-preview-64.json");
const FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_RETRIES = 3;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

// MyTV 0.9.5 host surface. endpoint.current is always null and endpoint.url()
// throws UNSUPPORTED until an endpoint is selected; log.* is intentionally a no-op.
const SUPPORTED_HG_APIS = new Set([
  "hg.settings", "hg.settings.get", "hg.settings.getAll",
  "hg.storage", "hg.storage.set", "hg.storage.get", "hg.storage.delete", "hg.storage.keys", "hg.storage.clear",
  "hg.codec", "hg.codec.utf8Encode", "hg.codec.utf8Decode", "hg.codec.base64Encode", "hg.codec.base64Decode", "hg.codec.hexEncode", "hg.codec.hexDecode",
  "hg.http",
  "hg.html",
  "hg.log",
  "hg.endpoint",
  "hg.http.fetch",
  "hg.html.parse",
  "hg.PluginError",
  "hg.endpoint.current",
  "hg.endpoint.url",
  "hg.log.debug",
  "hg.log.info",
  "hg.log.warn",
  "hg.log.error",
]);
const EXPOSED_BUT_UNAVAILABLE_HG_APIS = new Set(["hg.endpoint.url"]);
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST"]);
const ALLOWED_REQUEST_HEADERS = new Set(["accept", "content-type"]);
const ALLOWED_RESPONSE_TYPES = new Set(["json", "text", "arrayBuffer"]);
const ALLOWED_FETCH_OPTIONS = new Set([
  "url", "method", "headers", "body", "responseType", "timeoutMs", "signal",
  "cache", "retry", "maxBytes",
]);
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "origin",
  "referer",
  "user-agent",
  "accept-language",
  "x-api-key",
  "x-requested-with",
  "x-forwarded-for",
  "x-real-ip",
  "proxy-authorization",
  "range",
]);
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEMVER3_PATTERN = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const MAX_RUNTIME_CODE_BYTES = 256 * 1024;

function parseArgs(argv) {
  const args = { manifest: DEFAULT_MANIFEST, all: false, json: false, mirrorCommit: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest") {
      const value = argv[++i];
      if (!value) throw new Error("--manifest requires a path");
      args.manifest = path.resolve(value);
    } else if (arg === "--mirror-commit") {
      const value = argv[++i];
      if (!value || !/^[0-9a-f]{40}$/i.test(value)) throw new Error("--mirror-commit requires a 40-character git SHA");
      args.mirrorCommit = value.toLowerCase();
    } else if (arg === "--all") {
      args.all = true;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/audit-hpp-compatibility.mjs [--manifest PATH] [--mirror-commit SHA] [--all] [--json]");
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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mirrorUrlFor(manifestUrl, ref) {
  const url = new URL(manifestUrl);
  if (url.hostname !== "raw.githubusercontent.com") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 4) return null;
  const [owner, repo, originalRef, ...rest] = parts;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref ?? originalRef}/${rest.join("/")}`;
}

async function fetchTextOnce(url) {
  const response = await fetch(url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: "text/plain, application/javascript, */*;q=0.5" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_SOURCE_BYTES) throw new Error("source exceeds 2 MiB static audit bound");
  const text = await response.text();
  if (bytesOf(text) > MAX_SOURCE_BYTES) throw new Error("source exceeds 2 MiB static audit bound");
  return text;
}

async function fetchSource(manifestUrl, mirrorCommit) {
  const pinnedMirror = mirrorCommit ? mirrorUrlFor(manifestUrl, mirrorCommit) : null;
  if (mirrorCommit && !pinnedMirror) throw new Error(`Cannot map ${manifestUrl} to pinned jsDelivr mirror`);
  if (pinnedMirror) {
    return { url: pinnedMirror, text: await fetchTextOnce(pinnedMirror) };
  }
  const candidates = [manifestUrl];
  const fallbackMirror = mirrorUrlFor(manifestUrl, null);
  if (fallbackMirror) candidates.push(fallbackMirror);
  let lastError;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < FETCH_RETRIES; attempt += 1) {
      try {
        return { url: candidate, text: await fetchTextOnce(candidate) };
      } catch (error) {
        lastError = error;
        if (attempt + 1 < FETCH_RETRIES) await sleep(400 * (attempt + 1));
      }
    }
  }
  throw new Error(`Failed to fetch ${manifestUrl}: ${lastError?.message ?? lastError}`);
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

async function loadMyTvStaticMetaParsers() {
  const result = await esbuild.build({
    absWorkingDir: REPO_ROOT,
    entryPoints: ["src/worker/lib/hpp-meta.ts"],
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

function isIdentifierStart(ch) {
  return ch === "$" || ch === "_" || /[A-Za-z]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isIdentifierPart(ch) {
  return isIdentifierStart(ch) || /[0-9]/.test(ch);
}

function decodeStringBody(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) return out;
    const esc = raw[i];
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "v") out += "\v";
    else if (esc === "0") out += "\0";
    else if (esc === "x") {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
      }
    } else if (esc === "u") {
      if (raw[i + 1] === "{") {
        const end = raw.indexOf("}", i + 2);
        if (end > i + 2) {
          const hex = raw.slice(i + 2, end);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) out += String.fromCodePoint(Number.parseInt(hex, 16));
          i = end;
        }
      } else {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        }
      }
    } else if (esc === "\n" || esc === "\r") {
      if (esc === "\r" && raw[i + 1] === "\n") i += 1;
    } else {
      out += esc;
    }
  }
  return out;
}

/**
 * A display-only JS tokenizer. It skips comments and never evaluates source.
 * It intentionally treats template literals as opaque strings and skips regex
 * bodies using a conservative context heuristic.
 */
function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let canStartRegex = true;
  let pendingControlParen = false;
  const parenStack = [];
  const expressionPrefixWords = new Set([
    "await", "case", "delete", "do", "else", "in", "instanceof", "new", "of",
    "return", "throw", "typeof", "void", "yield",
  ]);
  const controlWords = new Set(["if", "while", "for", "with"]);

  function advanceText(text) {
    for (const ch of text) if (ch === "\n") line += 1;
  }

  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch) || ch === "\ufeff") {
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }
    if (i === 0 && ch === "#" && source[1] === "!") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i + 2);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) break;
      advanceText(source.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let j = i + 1;
      let raw = "";
      while (j < source.length) {
        const c = source[j];
        if (c === "\\") {
          raw += c + (source[j + 1] ?? "");
          if (source[j + 1] === "\n") line += 1;
          j += 2;
          continue;
        }
        if (c === quote) break;
        if (c === "\n") line += 1;
        raw += c;
        j += 1;
      }
      tokens.push({ kind: "string", value: decodeStringBody(raw), raw: source.slice(i, j + 1), line: startLine });
      i = j + 1;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === "`") {
      const startLine = line;
      let j = i + 1;
      let depth = 0;
      while (j < source.length) {
        const c = source[j];
        if (c === "\\") {
          if (source[j + 1] === "\n") line += 1;
          j += 2;
          continue;
        }
        if (c === "`" && depth === 0) break;
        if (c === "$" && source[j + 1] === "{") {
          depth += 1;
          j += 2;
          continue;
        }
        if (c === "}" && depth > 0) depth -= 1;
        if (c === "\n") line += 1;
        j += 1;
      }
      const raw = source.slice(i + 1, j);
      tokens.push({
        kind: "template",
        value: raw.includes("${") ? raw : decodeStringBody(raw),
        raw: source.slice(i, j + 1),
        line: startLine,
      });
      i = j + 1;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      while (j < source.length) {
        const c = source[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "\n") line += 1;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          while (j < source.length && /[a-z]/i.test(source[j])) j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ kind: "regex", value: "", raw: source.slice(i, j), line: startLine });
      i = j;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (isIdentifierStart(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && isIdentifierPart(source[i])) i += 1;
      const value = source.slice(start, i);
      tokens.push({ kind: "word", value, raw: value, line });
      pendingControlParen = controlWords.has(value);
      canStartRegex = expressionPrefixWords.has(value);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[0-9a-fA-FxXoObBnN._]/.test(source[i])) i += 1;
      const raw = source.slice(start, i);
      tokens.push({ kind: "number", value: Number(raw.replace(/_/g, "")), raw, line });
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    const multi = ["===", "!==", "...", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "=>"]
      .find(candidate => source.startsWith(candidate, i));
    const punct = multi ?? ch;
    const start = i;
    i += punct.length;
    if (punct === "(") {
      parenStack.push(pendingControlParen);
      pendingControlParen = false;
      canStartRegex = true;
    } else if (punct === ")") {
      const closesControl = parenStack.pop() ?? false;
      pendingControlParen = false;
      canStartRegex = closesControl;
    } else {
      pendingControlParen = false;
      canStartRegex = punct !== "]" && punct !== "}" && punct !== "." && punct !== "?.";
    }
    tokens.push({ kind: "punct", value: punct, raw: punct, line });
  }
  return tokens;
}

function computeDepths(tokens) {
  const depth = new Array(tokens.length);
  let d = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    depth[i] = d;
    const value = tokens[i].value;
    if (tokens[i].kind === "punct" && ["{", "(", "["].includes(value)) d += 1;
    else if (tokens[i].kind === "punct" && ["}", ")", "]"].includes(value)) d = Math.max(0, d - 1);
  }
  return depth;
}

function isPunct(token, value) {
  return token?.kind === "punct" && token.value === value;
}

function isWord(token, value) {
  return token?.kind === "word" && token.value === value;
}

function parseLiteral(tokens, startIndex) {
  const token = tokens[startIndex];
  if (!token) return { value: "[eof]", end: startIndex };
  if (token.kind === "string" || token.kind === "template") {
    if (token.kind === "template" && String(token.value).includes("${")) return { value: "[dynamic-template]", end: startIndex + 1 };
    return { value: token.value, end: startIndex + 1 };
  }
  if (token.kind === "number") return { value: token.value, end: startIndex + 1 };
  if (isWord(token, "true")) return { value: true, end: startIndex + 1 };
  if (isWord(token, "false")) return { value: false, end: startIndex + 1 };
  if (isWord(token, "null")) return { value: null, end: startIndex + 1 };
  if (isWord(token, "undefined")) return { value: null, end: startIndex + 1 };
  if (isPunct(token, "-") || isPunct(token, "+")) {
    const next = tokens[startIndex + 1];
    if (next?.kind === "number") return { value: (token.value === "-" ? -1 : 1) * next.value, end: startIndex + 2 };
  }
  if (isPunct(token, "[")) {
    const values = [];
    let i = startIndex + 1;
    while (i < tokens.length && !isPunct(tokens[i], "]")) {
      if (isPunct(tokens[i], ",")) {
        i += 1;
        continue;
      }
      const parsed = parseLiteral(tokens, i);
      values.push(parsed.value);
      i = parsed.end;
      if (i < tokens.length && !isPunct(tokens[i], ",") && !isPunct(tokens[i], "]")) {
        const skipped = skipBalanced(tokens, i);
        i = skipped;
      }
    }
    return { value: values, end: Math.min(i + 1, tokens.length) };
  }
  if (isPunct(token, "{")) {
    const object = {};
    let i = startIndex + 1;
    while (i < tokens.length && !isPunct(tokens[i], "}")) {
      if (isPunct(tokens[i], ",")) {
        i += 1;
        continue;
      }
      if (isPunct(tokens[i], "...")) {
        object["..."] = "[spread]";
        i = skipBalanced(tokens, i + 1);
        continue;
      }
      const keyToken = tokens[i];
      if (!keyToken || !["word", "string", "number"].includes(keyToken.kind)) {
        object["[dynamic]"] = `[${keyToken?.raw ?? "eof"}]`;
        i = skipBalanced(tokens, i + 1);
        continue;
      }
      const key = String(keyToken.value);
      i += 1;
      if (isPunct(tokens[i], ":")) {
        const parsed = parseLiteral(tokens, i + 1);
        object[key] = parsed.value;
        i = parsed.end;
      } else if (isPunct(tokens[i], "(")) {
        object[key] = "[method]";
        i = skipBalanced(tokens, i);
      } else {
        object[key] = "[shorthand]";
      }
      if (i < tokens.length && !isPunct(tokens[i], ",") && !isPunct(tokens[i], "}")) i = skipBalanced(tokens, i);
    }
    return { value: object, end: Math.min(i + 1, tokens.length) };
  }
  return { value: `[dynamic:${token.raw}]`, end: startIndex + 1 };
}

function skipBalanced(tokens, startIndex) {
  const opener = tokens[startIndex]?.value;
  if (!["{", "(", "["].includes(opener)) return startIndex + 1;
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const close = pairs[opener];
  let depth = 1;
  let i = startIndex + 1;
  while (i < tokens.length && depth > 0) {
    if (isPunct(tokens[i], opener)) depth += 1;
    else if (isPunct(tokens[i], close)) depth -= 1;
    i += 1;
  }
  return i;
}

function isStaticInitializer(tokens) {
  if (!tokens.length) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === "string" || token.kind === "number" || token.kind === "regex") continue;
    if (token.kind === "template") {
      if (String(token.raw ?? token.value).includes("${")) return false;
      continue;
    }
    if (token.kind === "word") {
      if (["true", "false", "null"].includes(token.value)) continue;
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const propertyKey = isPunct(next, ":") && (isPunct(prev, "{") || isPunct(prev, ","));
      if (propertyKey) continue;
      return false;
    }
    if (token.kind === "punct") {
      if (["{", "}", "[", "]", ":", ","].includes(token.value)) continue;
      if (["+", "-"].includes(token.value)) {
        const prev = tokens[i - 1];
        if (!prev || isPunct(prev, "[") || isPunct(prev, "{") || isPunct(prev, ":") || isPunct(prev, ",")) continue;
        return false;
      }
      return false;
    }
    return false;
  }
  return true;
}

function findConstStatementEnd(tokens, depth, start) {
  for (let i = start; i < tokens.length; i += 1) {
    if (depth[i] === 0 && isPunct(tokens[i], ";")) return i + 1;
    if (i > start && depth[i] === 0 && tokens[i].line > tokens[i - 1].line) {
      const t = tokens[i];
      if (t.kind === "word" && ["const", "let", "var", "function", "async", "class", "export", "import", "for"].includes(t.value)) {
        return i;
      }
    }
  }
  return tokens.length;
}

function findBlockEnd(tokens, openBraceIndex) {
  let d = 0;
  for (let i = openBraceIndex; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], "{")) d += 1;
    else if (isPunct(tokens[i], "}")) {
      d -= 1;
      if (d === 0) return i + 1;
    }
  }
  return tokens.length;
}

function findNextTopLevelBrace(tokens, depth, start) {
  for (let i = start; i < tokens.length; i += 1) {
    if (depth[i] === 0 && isPunct(tokens[i], "{")) return i;
    if (depth[i] === 0 && isPunct(tokens[i], ";")) return -1;
  }
  return -1;
}

function analyzeModuleStructure(tokens, depth) {
  const statements = [];
  let i = 0;
  while (i < tokens.length) {
    if (depth[i] !== 0) {
      i += 1;
      continue;
    }
    if (isPunct(tokens[i], ";")) {
      i += 1;
      continue;
    }
    const t = tokens[i];
    if (t.kind !== "word") {
      i += 1;
      continue;
    }
    if (t.value === "export") {
      const next = tokens[i + 1];
      if (isWord(next, "const")) {
        const name = tokens[i + 2]?.kind === "word" ? tokens[i + 2].value : "?";
        const end = findConstStatementEnd(tokens, depth, i + 3);
        statements.push({
          kind: name === "meta" ? "meta" : "export-const",
          label: name === "meta" ? "export const meta" : `export const ${name}`,
          name,
          allowed: name === "meta",
        });
        i = end;
        continue;
      }
      if (isWord(next, "default")) {
        let j = i + 2;
        let isAsync = false;
        if (isWord(tokens[j], "async")) {
          isAsync = true;
          j += 1;
        }
        if (isWord(tokens[j], "function")) {
          const generator = isPunct(tokens[j + 1], "*");
          const name = !generator && tokens[j + 1]?.kind === "word" ? tokens[j + 1].value : "";
          const brace = findNextTopLevelBrace(tokens, depth, j + 1);
          const end = brace >= 0 ? findBlockEnd(tokens, brace) : findConstStatementEnd(tokens, depth, j + 1);
          statements.push({
            kind: "default",
            label: `export default ${isAsync ? "async " : ""}${generator ? "function*" : "function"}${name ? ` ${name}` : ""}`,
            defaultKind: generator ? "generator" : isAsync ? "async function" : "function",
            allowed: !generator,
          });
          i = end;
          continue;
        }
        // Arrow factory: locate `=>`, then require a block body.
        let arrow = j;
        let nesting = 0;
        while (arrow < tokens.length) {
          if (["(", "[", "{"].some(value => isPunct(tokens[arrow], value))) nesting += 1;
          else if ([")", "]", "}"].some(value => isPunct(tokens[arrow], value))) nesting -= 1;
          if (nesting === 0 && isPunct(tokens[arrow], "=>")) break;
          if (nesting === 0 && isPunct(tokens[arrow], ";")) break;
          arrow += 1;
        }
        if (isPunct(tokens[arrow], "=>")) {
          const after = tokens[arrow + 1];
          if (isPunct(after, "{")) {
            const end = findBlockEnd(tokens, arrow + 1);
            statements.push({
              kind: "default",
              label: `export default ${isAsync ? "async " : ""}arrow(block)`,
              defaultKind: isAsync ? "async arrow-block" : "arrow-block",
              allowed: true,
            });
            i = end;
            continue;
          }
          const end = findConstStatementEnd(tokens, depth, arrow + 2);
          statements.push({
            kind: "default",
            label: `export default ${isAsync ? "async " : ""}arrow(expression)`,
            defaultKind: isAsync ? "async arrow-expression" : "arrow-expression",
            allowed: false,
          });
          i = end;
          continue;
        }
        const end = findConstStatementEnd(tokens, depth, i + 2);
        statements.push({ kind: "default", label: "export default (unsupported)", defaultKind: "other", allowed: false });
        i = end;
        continue;
      }
      const end = findConstStatementEnd(tokens, depth, i + 2);
      statements.push({ kind: "export", label: `export ${next?.value ?? "?"}`, allowed: false });
      i = end;
      continue;
    }
    if (t.value === "const") {
      const name = tokens[i + 1]?.kind === "word" ? tokens[i + 1].value : "?";
      const end = findConstStatementEnd(tokens, depth, i + 2);
      let eq = -1;
      for (let k = i + 2; k < end; k += 1) {
        if (isPunct(tokens[k], "=")) {
          eq = k;
          break;
        }
      }
      const initializerEnd = end > i && isPunct(tokens[end - 1], ";") ? end - 1 : end;
      const staticOk = eq >= 0 && isStaticInitializer(tokens.slice(eq + 1, initializerEnd));
      statements.push({
        kind: "const",
        label: `const ${name}`,
        name,
        static: staticOk,
        allowed: staticOk,
      });
      i = end;
      continue;
    }
    if (t.value === "async" && isWord(tokens[i + 1], "function")) {
      const name = tokens[i + 2]?.kind === "word" ? tokens[i + 2].value : "";
      const brace = findNextTopLevelBrace(tokens, depth, i + 2);
      const end = brace >= 0 ? findBlockEnd(tokens, brace) : i + 1;
      statements.push({ kind: "helper", label: `async function ${name}`, allowed: Boolean(name) });
      i = end;
      continue;
    }
    if (t.value === "function" || t.value === "class") {
      const name = tokens[i + 1]?.kind === "word" ? tokens[i + 1].value : "";
      const brace = findNextTopLevelBrace(tokens, depth, i + 1);
      const end = brace >= 0 ? findBlockEnd(tokens, brace) : i + 1;
      statements.push({ kind: "declaration", label: `${t.value} ${name}`, allowed: t.value === "function" && Boolean(name) });
      i = end;
      continue;
    }
    if (["let", "var", "import", "for", "if", "while", "switch", "try"].includes(t.value)) {
      const name = ["let", "var"].includes(t.value) && tokens[i + 1]?.kind === "word" ? ` ${tokens[i + 1].value}` : "";
      const brace = findNextTopLevelBrace(tokens, depth, i + 1);
      const end = brace >= 0 ? findBlockEnd(tokens, brace) : findConstStatementEnd(tokens, depth, i + 1);
      statements.push({ kind: "blocked", label: `${t.value}${name}`, allowed: false });
      i = end;
      continue;
    }
    statements.push({ kind: "blocked", label: `statement ${t.value}`, allowed: false });
    i = findConstStatementEnd(tokens, depth, i + 1);
  }
  const defaultStatement = statements.find(statement => statement.kind === "default");
  const blockedTopLevel = statements.filter(statement => statement.allowed === false && statement.kind !== "default" && statement.kind !== "const").map(statement => statement.label);
  const staticConsts = statements.filter(statement => statement.kind === "const" && statement.allowed).map(statement => statement.name);
  const dynamicConsts = statements.filter(statement => statement.kind === "const" && !statement.allowed).map(statement => statement.name);
  const defaultKind = defaultStatement?.defaultKind ?? "missing";
  const topStarts = statements.map(statement => statement.label);
  const allowed = blockedTopLevel.length === 0 && dynamicConsts.length === 0
    && ["function", "async function", "arrow-block", "async arrow-block"].includes(defaultKind);
  return {
    statements,
    topStarts,
    staticConsts,
    dynamicConsts,
    blockedTopLevel,
    defaultKind,
    allowed,
    hasMeta: statements.some(statement => statement.kind === "meta"),
  };
}

function findMetaLiteral(tokens, depth) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (depth[i] !== 0) continue;
    if (isWord(tokens[i], "export") && isWord(tokens[i + 1], "const") && isWord(tokens[i + 2], "meta") && isPunct(tokens[i + 3], "=") && isPunct(tokens[i + 4], "{")) {
      const parsed = parseLiteral(tokens, i + 4);
      return { ...parsed, start: i + 4 };
    }
  }
  return null;
}

function collectHgApis(tokens) {
  const apis = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isWord(tokens[i], "hg") || isPunct(tokens[i - 1], ".")) continue;
    const parts = ["hg"];
    let j = i + 1;
    while (isPunct(tokens[j], ".") && tokens[j + 1]?.kind === "word") {
      parts.push(tokens[j + 1].value);
      j += 2;
    }
    if (parts.length > 1) apis.add(parts.join("."));
    // Record only the full accessed path; parent prefixes are not separate APIs.
  }
  return [...apis].sort();
}

function collectObjectKeys(tokens, openIndex) {
  const keys = [];
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct" && ["{", "(", "["].includes(t.value)) {
      depth += 1;
      continue;
    }
    if (t.kind === "punct" && ["}", ")", "]"].includes(t.value)) {
      depth -= 1;
      if (depth <= 0) break;
      continue;
    }
    if (depth !== 1) continue;
    const prev = tokens[i - 1];
    if (!(isPunct(prev, "{") || isPunct(prev, ","))) continue;
    if (!["word", "string", "number"].includes(t.kind)) continue;
    if (isPunct(tokens[i + 1], ":") || isPunct(tokens[i + 1], "(")) keys.push(String(t.value));
  }
  return keys;
}

function collectHeaderUsage(tokens, metaRange = null) {
  const inMeta = index => Boolean(metaRange && index >= metaRange.start && index < metaRange.end);
  const found = new Set();
  const responseTypes = new Set();
  const httpMethods = new Set();
  const fetchOptionKeys = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (inMeta(i)) continue;
    if (isWord(tokens[i], "headers") && isPunct(tokens[i + 1], ":") && isPunct(tokens[i + 2], "{")) {
      for (const key of collectObjectKeys(tokens, i + 2)) found.add(key.toLowerCase());
    }
    if (isWord(tokens[i], "responseType") && isPunct(tokens[i + 1], ":")) {
      const next = tokens[i + 2];
      if (next?.kind === "string") responseTypes.add(next.value);
    }
    if (isWord(tokens[i], "method") && isPunct(tokens[i + 1], ":")) {
      const next = tokens[i + 2];
      if (next?.kind === "string") httpMethods.add(next.value.toUpperCase());
    }
    if (isWord(tokens[i], "hg") && isPunct(tokens[i + 1], ".") && isWord(tokens[i + 2], "http") && isPunct(tokens[i + 3], ".") && isWord(tokens[i + 4], "fetch") && isPunct(tokens[i + 5], "(")) {
      const arg = tokens[i + 6];
      if (isPunct(arg, "{")) {
        for (const key of collectObjectKeys(tokens, i + 6)) fetchOptionKeys.add(key);
      }
    }
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (inMeta(i)) continue;
    const t = tokens[i];
    if (!["word", "string"].includes(t.kind)) continue;
    const key = String(t.value).toLowerCase();
    if (!SENSITIVE_HEADER_NAMES.has(key)) continue;
    if (isPunct(tokens[i + 1], ":") || isPunct(tokens[i - 1], "{") || isPunct(tokens[i - 1], ",")) found.add(key);
  }
  return {
    headerNames: [...found].sort(),
    disallowedHeaders: [...found].filter(name => !ALLOWED_REQUEST_HEADERS.has(name)).sort(),
    responseTypes: [...responseTypes].sort(),
    disallowedResponseTypes: [...responseTypes].filter(type => !ALLOWED_RESPONSE_TYPES.has(type)).sort(),
    httpMethods: [...httpMethods].sort(),
    disallowedMethods: [...httpMethods].filter(method => !ALLOWED_HTTP_METHODS.has(method)).sort(),
    fetchOptions: [...fetchOptionKeys].sort(),
    disallowedFetchOptions: [...fetchOptionKeys].filter(key => !ALLOWED_FETCH_OPTIONS.has(key)).sort(),
  };
}

function collectCapabilities(tokens, depth) {
  const groupHasMethod = (group, method) => {
    for (let i = 0; i < tokens.length; i += 1) {
      if (!isWord(tokens[i], group)) continue;
      if (!(isPunct(tokens[i + 1], ":") || isPunct(tokens[i + 1], "="))) continue;
      if (!isPunct(tokens[i + 2], "{")) continue;
      for (const key of collectObjectKeys(tokens, i + 2)) {
        if (key === method) return true;
      }
      const end = skipBalanced(tokens, i + 2);
      for (let k = i + 3; k < end - 1; k += 1) {
        if (!isWord(tokens[k], method)) continue;
        if (isPunct(tokens[k + 1], ":") || isPunct(tokens[k + 1], "(")) return true;
      }
    }
    return false;
  };
  const search = groupHasMethod("search", "search");
  const getDetail = groupHasMethod("media", "getDetail");
  const resolvePlayback = groupHasMethod("media", "resolvePlayback");
  return { search, getDetail, resolvePlayback };
}

function findInsecureUrls(tokens) {
  const found = new Set();
  for (const token of tokens) {
    if (!["string", "template"].includes(token.kind)) continue;
    const text = String(token.value ?? "");
    for (const match of text.matchAll(/http:\/\/[^\s'"`<>]+/g)) found.add(match[0]);
  }
  return [...found].slice(0, 8);
}

function findLicense(source, meta) {
  const candidates = [];
  if (meta && typeof meta === "object") {
    for (const key of ["license", "licence", "spdx", "copyright"]) {
      if (meta[key] !== undefined) candidates.push(`meta.${key}=${JSON.stringify(meta[key])}`);
    }
  }
  const commentLines = source.split(/\r?\n/).slice(0, 80);
  for (const line of commentLines) {
    if (!/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    if (/licen[cs]e|spdx|copyright|©|版权|许可|授权/i.test(line)) candidates.push(`header:${line.trim().slice(0, 120)}`);
  }
  return candidates.length ? [...new Set(candidates)] : ["未声明"];
}

function findUnsupportedHgApis(hgApis) {
  return hgApis.filter(api => !SUPPORTED_HG_APIS.has(api));
}

function classifyAdmission({ sourceBytes, runtimeError, moduleInfo, meta, defaultBodyHasForbiddenMeta }) {
  if (!runtimeError) return [];
  const reasons = [];
  const message = runtimeError.message ?? "";
  if (sourceBytes > MAX_RUNTIME_CODE_BYTES) reasons.push(`code>${MAX_RUNTIME_CODE_BYTES}`);
  if (!moduleInfo.allowed) {
    if (!moduleInfo.hasMeta) reasons.push("missing-static-meta");
    for (const label of moduleInfo.blockedTopLevel) reasons.push(`blocked-top-level:${label}`);
    for (const name of moduleInfo.dynamicConsts) reasons.push(`non-static-const:${name}`);
    if (moduleInfo.defaultKind === "missing") reasons.push("missing-default");
    else if (moduleInfo.defaultKind === "generator") reasons.push("generator-default");
    else if (moduleInfo.defaultKind === "arrow-expression" || moduleInfo.defaultKind === "async arrow-expression") reasons.push("arrow-expression-default");
    else if (moduleInfo.defaultKind === "other") reasons.push("invalid-default-export");
  }
  if (defaultBodyHasForbiddenMeta) reasons.push("default-references-meta-or-dynamic");
  if (!meta || typeof meta !== "object" || meta["[dynamic]"] !== undefined || meta["..."] !== undefined) {
    reasons.push("meta-not-static-literal");
  } else {
    if (typeof meta.protocol !== "number" || meta.protocol !== 1) reasons.push("protocol!=1");
    if (meta.mature === undefined) reasons.push("mature-missing");
    else if (typeof meta.mature !== "boolean") reasons.push("mature-not-boolean");
    if (typeof meta.id !== "string" || !ID_PATTERN.test(meta.id)) reasons.push("id-invalid");
    if (typeof meta.version !== "string" || !SEMVER3_PATTERN.test(meta.version)) reasons.push("version-not-semver3");
    if (typeof meta.name !== "string" || !meta.name.trim() || [...meta.name].length > 160) reasons.push("name-invalid");
  }
  // The bundled 0.9.5 parser is authoritative. If our lightweight structural
  // classifier missed an edge case, retain an explicit fallback reason.
  if (!reasons.length) {
    if (message.includes("模块结构")) reasons.push("module-contract-other");
    else if (message.includes("meta.mature")) reasons.push("mature-missing");
    else if (message.includes("meta.protocol")) reasons.push("protocol!=1");
    else if (message.includes("meta.id")) reasons.push("id-invalid");
    else if (message.includes("meta.version")) reasons.push("version-not-semver3");
    else if (message.includes("meta.name")) reasons.push("name-invalid");
    else reasons.push("runtime-contract-other");
  }
  return [...new Set(reasons)];
}

function defaultBodyForbiddenReference(tokens, depth) {
  let bodyStart = -1;
  let bodyDepth = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (depth[i] !== 0 || !isWord(tokens[i], "export") || !isWord(tokens[i + 1], "default")) continue;
    let j = i + 2;
    if (isWord(tokens[j], "async")) j += 1;
    if (isWord(tokens[j], "function")) {
      while (j < tokens.length && !isPunct(tokens[j], "{")) j += 1;
      bodyStart = j;
      bodyDepth = depth[j] + 1;
      break;
    }
    // Arrow factory: find `=>` then only scan block-body arrows.
    let nesting = 0;
    while (j < tokens.length) {
      if (["(", "[", "{"].some(value => isPunct(tokens[j], value))) nesting += 1;
      else if ([")", "]", "}"].some(value => isPunct(tokens[j], value))) nesting -= 1;
      if (nesting === 0 && isPunct(tokens[j], "=>")) break;
      j += 1;
    }
    if (isPunct(tokens[j + 1], "{")) {
      bodyStart = j + 1;
      bodyDepth = depth[j + 1] + 1;
    }
    break;
  }
  if (bodyStart < 0) return false;
  let nesting = 0;
  for (let i = bodyStart; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], "{")) nesting += 1;
    else if (isPunct(tokens[i], "}")) {
      nesting -= 1;
      if (nesting === 0) break;
    }
    if (tokens[i].kind !== "word") continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const memberAccess = isPunct(prev, ".") || (isPunct(prev, "?") && isPunct(tokens[i - 2], "."));
    if (!memberAccess && ["meta", "eval", "Function", "import", "export"].includes(tokens[i].value)) {
      const propertyKey = tokens[i].value === "meta" && isPunct(next, ":") && (isPunct(prev, "{") || isPunct(prev, ","));
      if (!propertyKey) return true;
    }
  }
  return false;
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => typeof item === "string" ? item : JSON.stringify(item));
}

function makeBlockerCodes({ admission, hgApis, headerUsage, insecureUrls, manifest, sourceMeta }) {
  const runtime = [];
  const unsupported = findUnsupportedHgApis(hgApis);
  for (const api of unsupported) runtime.push(api);
  if (hgApis.includes("hg.endpoint.url")) runtime.push("endpoint.url+unavailable");
  if (headerUsage.disallowedHeaders.length) runtime.push(`headers:${headerUsage.disallowedHeaders.join("+")}`);
  if (headerUsage.disallowedMethods.length) runtime.push(`method:${headerUsage.disallowedMethods.join("+")}`);
  if (headerUsage.disallowedResponseTypes.length) runtime.push(`responseType:${headerUsage.disallowedResponseTypes.join("+")}`);
  if (headerUsage.disallowedFetchOptions.length) runtime.push(`fetchOption:${headerUsage.disallowedFetchOptions.join("+")}`);
  if (insecureUrls.length) runtime.push("insecure-http-literal");
  if (manifest.id !== sourceMeta?.id) runtime.push("manifest/source-id-mismatch");
  if (manifest.version !== sourceMeta?.version) runtime.push("manifest/source-version-mismatch");
  if (manifest.name !== sourceMeta?.name) runtime.push("manifest/source-name-mismatch");
  if (typeof sourceMeta?.mature === "boolean" && manifest.mature !== sourceMeta.mature) runtime.push("manifest/source-mature-mismatch");
  return { admission: [...new Set(admission)], runtime: [...new Set(runtime)] };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifestRaw = JSON.parse(fs.readFileSync(args.manifest, "utf8"));
  if (!Array.isArray(manifestRaw.plugins)) throw new Error("Manifest missing plugins[]");
  const manifestPlugins = manifestRaw.plugins;
  const selected = args.all ? manifestPlugins : manifestPlugins.filter(plugin => plugin.mature === false);
  const parsers = await loadMyTvStaticMetaParsers();

  const sources = await mapConcurrent(selected, FETCH_CONCURRENCY, async plugin => {
    const fetched = await fetchSource(plugin.url, args.mirrorCommit);
    return { plugin, source: fetched.text, sourceUrlUsed: fetched.url };
  });

  const rows = sources.map(({ plugin, source, sourceUrlUsed }, index) => {
    const tokens = tokenize(source);
    const depth = computeDepths(tokens);
    const moduleInfo = analyzeModuleStructure(tokens, depth);
    const metaLiteral = findMetaLiteral(tokens, depth);
    const sourceMeta = metaLiteral?.value ?? null;
    const metaRange = metaLiteral ? { start: metaLiteral.start, end: metaLiteral.end } : null;
    const hgApis = collectHgApis(tokens);
    const headerUsage = collectHeaderUsage(tokens, metaRange);
    const capabilities = collectCapabilities(tokens, depth);
    const insecureUrls = findInsecureUrls(tokens);
    const forbiddenMetaRef = defaultBodyForbiddenReference(tokens, depth);

    let runtimeError = null;
    let admitted = false;
    try {
      if(parsers.readHppRuntimeMeta(source).mature!==false)throw new Error("mature must be false");
      admitted = true;
    } catch (error) {
      runtimeError = {
        name: error?.name ?? "Error",
        code: error?.code ?? null,
        status: error?.status ?? null,
        message: error?.message ?? String(error),
      };
    }

    let looseMeta = null;
    let looseMetaError = null;
    try {
      looseMeta = parsers.readHppMeta(source);
    } catch (error) {
      looseMetaError = error?.message ?? String(error);
    }

    const sourceBytes = bytesOf(source);
    const admission = admitted ? [] : classifyAdmission({
      sourceBytes,
      runtimeError,
      moduleInfo,
      meta: sourceMeta,
      hgApis,
      defaultBodyHasForbiddenMeta: forbiddenMetaRef,
    });

    const blockers = makeBlockerCodes({
      admission,
      hgApis,
      headerUsage,
      insecureUrls,
      manifest: plugin,
      sourceMeta,
    });

    const features = stringList(sourceMeta?.features);
    const requires = Array.isArray(sourceMeta?.requires)
      ? sourceMeta.requires.map(item => {
          if (item && typeof item === "object") return `${item.type ?? "?"}:${item.name ?? "?"}`;
          return String(item);
        })
      : [];
    const linkDomains = stringList(sourceMeta?.linkDomains);
    const defaultHeaders = sourceMeta?.defaultHeaders && typeof sourceMeta.defaultHeaders === "object" && !Array.isArray(sourceMeta.defaultHeaders)
      ? Object.keys(sourceMeta.defaultHeaders)
      : [];

    return {
      index: index + 1,
      manifestId: plugin.id,
      manifestName: plugin.name,
      manifestVersion: plugin.version,
      manifestEnabled: plugin.enabled,
      manifestMature: plugin.mature,
      url: plugin.url,
      sourceUrlUsed,
      bytes: sourceBytes,
      sha256: sha256(source),
      sourceMetaSummary: looseMeta,
      sourceMeta: sourceMeta && {
        id: sourceMeta.id ?? null,
        name: sourceMeta.name ?? null,
        version: sourceMeta.version ?? null,
        protocol: sourceMeta.protocol ?? null,
        mature: sourceMeta.mature ?? null,
        kind: sourceMeta.kind ?? null,
        author: sourceMeta.author ?? null,
        description: sourceMeta.description ?? null,
        license: sourceMeta.license ?? sourceMeta.licence ?? null,
        features,
        requires,
        linkDomains,
        defaultHeaders,
        allowInsecureHttp: sourceMeta.allowInsecureHttp ?? null,
        timeouts: sourceMeta.timeouts ?? null,
        settingsCount: Array.isArray(sourceMeta.settings) ? sourceMeta.settings.length : 0,
      },
      module: moduleInfo,
      capabilities,
      hgApis,
      headerUsage,
      declaredDefaultHeaders: defaultHeaders,
      insecureUrls,
      admitted,
      admission,
      runtimeBlockers: blockers.runtime,
      license: findLicense(source, sourceMeta),
      readHppMetaError: looseMetaError,
      runtimeError,
    };
  });

  const countValues = values => Object.fromEntries(
    [...new Set(values)].sort().map(value => [value, values.filter(item => item === value).length]),
  );
  const admissionReasons = rows.flatMap(row => row.admission.map(reason => reason.startsWith("top-level:") ? "extra-top-level" : reason));
  const unsupportedApis = rows.flatMap(row => row.hgApis.filter(api => !SUPPORTED_HG_APIS.has(api)));
  const headers = rows.flatMap(row => row.headerUsage.disallowedHeaders);
  const defaultHeaders = rows.flatMap(row => row.declaredDefaultHeaders);
  const fetchOptions = rows.flatMap(row => row.headerUsage.disallowedFetchOptions);
  const capabilityPatterns = rows.map(row => {
    const caps = row.capabilities;
    return `${caps.search ? "S" : "-"}/${caps.getDetail ? "D" : "-"}/${caps.resolvePlayback ? "P" : "-"}`;
  });
  const summary = {
    manifest: args.manifest,
    mirrorCommit: args.mirrorCommit,
    manifestName: manifestRaw.name ?? null,
    total: manifestPlugins.length,
    general: manifestPlugins.filter(plugin => plugin.mature === false).length,
    mature: manifestPlugins.filter(plugin => plugin.mature === true).length,
    enabled: manifestPlugins.filter(plugin => plugin.enabled === true).length,
    analyzed: rows.length,
    admitted: rows.filter(row => row.admitted).length,
    failedAdmission: rows.filter(row => !row.admitted).length,
    allGeneralFailedAdmission: rows.length > 0 && rows.every(row => !row.admitted),
    admissionReasonCounts: countValues(admissionReasons),
    capabilityCounts: countValues(capabilityPatterns),
    missingSourceMature: rows.filter(row => typeof row.sourceMeta?.mature !== "boolean").length,
    unsupportedHgApiCounts: countValues(unsupportedApis),
    disallowedHeaderCounts: countValues(headers),
    declaredDefaultHeaderCounts: countValues(defaultHeaders),
    disallowedFetchOptionCounts: countValues(fetchOptions),
    licenseCounts: countValues(rows.flatMap(row => row.license)),
  };

  const payload = {
    generatedAt: new Date().toISOString(),
    staticOnly: true,
    note: "Third-party source was read as text only; no plugin code was evaluated, imported, or executed.",
    summary,
    rows,
  };

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`static-only HPP audit: analyzed ${summary.analyzed}/${summary.total} manifest entries`);
  console.log(`manifest: general=${summary.general}, mature=${summary.mature}, enabled=${summary.enabled}`);
  console.log(`admission: pass=${summary.admitted}, fail=${summary.failedAdmission}`);
  console.log("");
  const short = (items, limit = 4) => {
    if (!items.length) return "";
    const shown = items.slice(0, limit).join("、");
    return items.length > limit ? `${shown} 等 ${items.length} 项` : shown;
  };
  const formatModule = row => {
    const m = row.module;
    const parts = [`${m.staticConsts.length} 静态 const`];
    if (m.dynamicConsts.length) parts.push(`动态 const: ${short(m.dynamicConsts, 3)}`);
    if (m.blockedTopLevel.length) parts.push(`顶层: ${short(m.blockedTopLevel, 3)}`);
    parts.push(`default=${m.defaultKind}`);
    return parts.join("；");
  };
  const formatAdmission = row => {
    if (row.admitted) return "通过";
    const top = [];
    const dyn = [];
    const other = [];
    for (const reason of row.admission) {
      if (reason.startsWith("blocked-top-level:")) top.push(reason.slice("blocked-top-level:".length));
      else if (reason.startsWith("non-static-const:")) dyn.push(reason.slice("non-static-const:".length));
      else if (reason === "default-references-meta-or-dynamic") other.push("默认函数引用 meta/eval/Function");
      else if (reason === "mature-missing") other.push("缺 mature:false");
      else other.push(reason);
    }
    const parts = [];
    if (dyn.length) parts.push(`动态 const: ${short(dyn, 3)}`);
    if (top.length) parts.push(`顶层语句: ${short(top, 3)}`);
    if (other.length) parts.push(short(other, 4));
    return parts.join("；") || "模块契约不符";
  };
  const formatApis = row => {
    const apis = row.hgApis.filter(api => api !== "hg.http.fetch");
    return apis.length ? apis.join(", ") : "仅 hg.http.fetch";
  };
  const formatCaps = row => {
    const c = row.capabilities;
    const base = `${c.search ? "S" : "-"}/${c.getDetail ? "D" : "-"}/${c.resolvePlayback ? "P" : "-"}`;
    const extras = [];
    if (row.sourceMeta?.features?.length) extras.push(`features=${row.sourceMeta.features.join(",")}`);
    if (row.sourceMeta?.requires?.length) extras.push(`requires=${row.sourceMeta.requires.join(",")}`);
    if (row.sourceMeta?.settingsCount) extras.push(`settings×${row.sourceMeta.settingsCount}`);
    if (row.sourceMeta?.allowInsecureHttp === true) extras.push("allowInsecureHttp");
    return extras.length ? `${base}（${extras.join("; ")}）` : base;
  };
  console.log("| # | id（清单状态） | 版本/字节 | 实际模块结构 | 0.9.5 准入 | S/D/P 与声明 | 实际宿主 API（另均用 http.fetch） | 运行期阻塞 | 许可 |");
  console.log("|---:|---|---|---|---|---|---|---|---|");
  for (const row of rows) {
    const state = row.manifestEnabled ? "普通/启用" : "普通/停用";
    const version = `${row.manifestVersion}/${row.sourceMeta?.version ?? "?"} · ${row.bytes}B`;
    const blockers = row.runtimeBlockers.length ? row.runtimeBlockers.join("; ") : "—";
    console.log(`| ${row.index} | ${row.manifestId}（${state}） | ${version} | ${formatModule(row)} | ${formatAdmission(row)} | ${formatCaps(row)} | ${formatApis(row)} | ${blockers} | ${row.license.join("; ")} |`);
  }

}

export {
  tokenize,
  computeDepths,
  analyzeModuleStructure,
  findMetaLiteral,
  collectHgApis,
  collectHeaderUsage,
  collectCapabilities,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
