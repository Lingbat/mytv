#!/usr/bin/env node
/**
 * MyTV 0.9.2 external runtime feasibility probe (Java/JAR and Python).
 *
 * This script is deliberately self-contained and offline:
 *   - It never downloads software and never imports/executes third-party plugin code.
 *   - It writes tiny samples with no third-party dependencies into a temp directory.
 *   - Java sample: compiled with javac, packaged into a JAR, run with `java -jar`.
 *   - Python sample: run with `python3 -I -S -B -X utf8` (isolated, no site-packages).
 *   - It exercises NDJSON stdin/stdout framing, bounded stderr capture, timeout kill,
 *     crash detection, dependency boundaries and plain-subprocess filesystem access.
 *   - It starts only short-lived child processes and always attempts to clean them up.
 *     It does not add a service, edit app data, or connect to the network.
 *
 * Usage:
 *   node scripts/check-external-runtime.mjs [--json] [--require-all] [--keep-temp] [--timeout-ms N]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";

const SENTINEL_CONTENT = "mytv-runtime-fs-sentinel-local-only\n";
const ENV_SENTINEL_NAME = "MYTV_RUNTIME_SENTINEL";
const ENV_SENTINEL_VALUE = "host-env-secret-must-not-leak";
const DEFAULT_TIMEOUT_MS = 300;
const STDERR_CAP_BYTES = 2048;
const STDOUT_LINE_CAP_BYTES = 64 * 1024;

const JAVA_SAMPLE = `import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.LinkedHashMap;
import java.util.Map;

public class MyTvRuntimeProbe {
  public static void main(String[] args) throws Exception {
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    PrintWriter out = new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), false);
    String line;
    boolean running = true;
    while (running && (line = in.readLine()) != null) {
      if (line.trim().isEmpty()) continue;
      String id = "";
      try {
        Map<String, String> req = parseFlatObject(line);
        id = value(req, "id");
        String method = value(req, "method");
        String text = value(req, "text");
        long ms = parseLong(value(req, "ms"), 0L);
        int size = (int) Math.min(parseLong(value(req, "size"), 0L), 1000000L);
        String result;
        if ("echo".equals(method) || "ping".equals(method)) {
          result = "{\\"text\\":" + quote(text)
            + ",\\"utf8Bytes\\":" + text.getBytes(StandardCharsets.UTF_8).length
            + ",\\"pid\\":" + pid() + "}";
        } else if ("stderr".equals(method)) {
          StringBuilder sb = new StringBuilder("mytv-stderr-probe:");
          for (int i = 0; i < size; i++) sb.append('x');
          System.err.println(sb.toString());
          System.err.flush();
          result = "{\\"stderrBytes\\":" + sb.length() + "}";
        } else if ("sleep".equals(method)) {
          Thread.sleep(ms);
          result = "{\\"sleptMs\\":" + ms + "}";
        } else if ("dependency".equals(method)) {
          result = "{\\"classPath\\":" + quote(System.getProperty("java.class.path", ""))
            + ",\\"javaVersion\\":" + quote(System.getProperty("java.version", ""))
            + ",\\"runtimeVersion\\":" + quote(System.getProperty("java.runtime.version", ""))
            + ",\\"okhttp3\\":" + classPresent("okhttp3.OkHttpClient")
            + ",\\"jsoup\\":" + classPresent("org.jsoup.Jsoup")
            + ",\\"tvboxSpider\\":" + classPresent("com.github.catvod.crawler.Spider")
            + ",\\"androidWebView\\":" + classPresent("android.webkit.WebView")
            + ",\\"userHome\\":" + quote(System.getProperty("user.home", ""))
            + ",\\"envHome\\":" + nullableQuote(System.getenv("HOME"))
            + ",\\"envSentinel\\":" + nullableQuote(System.getenv("${ENV_SENTINEL_NAME}"))
            + "}";
        } else if ("isolation".equals(method)) {
          String content = new String(Files.readAllBytes(Paths.get(text)), StandardCharsets.UTF_8);
          result = "{\\"content\\":" + quote(content)
            + ",\\"envSentinel\\":" + nullableQuote(System.getenv("${ENV_SENTINEL_NAME}"))
            + ",\\"userDir\\":" + quote(System.getProperty("user.dir", ""))
            + "}";
        } else if ("crash".equals(method)) {
          System.exit(7);
          return;
        } else if ("shutdown".equals(method)) {
          result = "{\\"shutdown\\":true}";
          running = false;
        } else {
          throw new IllegalArgumentException("unknown method: " + method);
        }
        out.println("{\\"id\\":" + quote(id) + ",\\"ok\\":true,\\"result\\":" + result + "}");
      } catch (Throwable error) {
        out.println("{\\"id\\":" + quote(id) + ",\\"ok\\":false,\\"error\\":"
          + quote(error.getClass().getSimpleName() + ": " + error.getMessage()) + "}");
      }
      out.flush();
    }
  }

  private static long pid() {
    String name = ManagementFactory.getRuntimeMXBean().getName();
    int at = name.indexOf('@');
    try {
      return Long.parseLong(at > 0 ? name.substring(0, at) : "0");
    } catch (NumberFormatException error) {
      return 0L;
    }
  }

  private static String classPresent(String name) {
    try {
      Class.forName(name, false, MyTvRuntimeProbe.class.getClassLoader());
      return "true";
    } catch (Throwable error) {
      return "false";
    }
  }

  private static String value(Map<String, String> req, String key) {
    String result = req.get(key);
    return result == null ? "" : result;
  }

  private static long parseLong(String value, long fallback) {
    try {
      return Long.parseLong(value);
    } catch (NumberFormatException error) {
      return fallback;
    }
  }

  private static String nullableQuote(String value) {
    return value == null ? "null" : quote(value);
  }

  private static String quote(String value) {
    StringBuilder sb = new StringBuilder("\\"");
    for (int i = 0; i < value.length(); i++) {
      char ch = value.charAt(i);
      switch (ch) {
        case '"': sb.append("\\\\\\""); break;
        case '\\\\': sb.append("\\\\\\\\"); break;
        case '\\n': sb.append("\\\\n"); break;
        case '\\r': sb.append("\\\\r"); break;
        case '\\t': sb.append("\\\\t"); break;
        case '\\b': sb.append("\\\\b"); break;
        case '\\f': sb.append("\\\\f"); break;
        default:
          if (ch < 0x20) {
            sb.append(String.format("\\\\u%04x", (int) ch));
          } else {
            sb.append(ch);
          }
      }
    }
    return sb.append('"').toString();
  }

  private static final class Cursor {
    final String s;
    int i;
    Cursor(String s) { this.s = s; }
  }

  private static Map<String, String> parseFlatObject(String input) {
    Cursor c = new Cursor(input);
    Map<String, String> map = new LinkedHashMap<String, String>();
    skipWs(c);
    expect(c, '{');
    skipWs(c);
    if (peek(c) == '}') {
      c.i++;
      return map;
    }
    while (true) {
      skipWs(c);
      String key = readString(c);
      skipWs(c);
      expect(c, ':');
      skipWs(c);
      String value;
      if (peek(c) == '"') {
        value = readString(c);
      } else {
        int start = c.i;
        while (c.i < c.s.length()) {
          char ch = c.s.charAt(c.i);
          if (ch == ',' || ch == '}') break;
          c.i++;
        }
        value = c.s.substring(start, c.i).trim();
      }
      map.put(key, value);
      skipWs(c);
      char sep = peek(c);
      if (sep == ',') {
        c.i++;
        continue;
      }
      if (sep == '}') {
        c.i++;
        break;
      }
      throw new IllegalArgumentException("invalid JSON object");
    }
    return map;
  }

  private static void skipWs(Cursor c) {
    while (c.i < c.s.length() && Character.isWhitespace(c.s.charAt(c.i))) c.i++;
  }

  private static char peek(Cursor c) {
    if (c.i >= c.s.length()) throw new IllegalArgumentException("unexpected end of JSON");
    return c.s.charAt(c.i);
  }

  private static void expect(Cursor c, char expected) {
    skipWs(c);
    if (peek(c) != expected) throw new IllegalArgumentException("expected '" + expected + "'");
    c.i++;
  }

  private static String readString(Cursor c) {
    skipWs(c);
    expect(c, '"');
    StringBuilder sb = new StringBuilder();
    while (c.i < c.s.length()) {
      char ch = c.s.charAt(c.i++);
      if (ch == '"') return sb.toString();
      if (ch == '\\\\') {
        if (c.i >= c.s.length()) throw new IllegalArgumentException("dangling JSON escape");
        char esc = c.s.charAt(c.i++);
        switch (esc) {
          case '"': sb.append('"'); break;
          case '\\\\': sb.append('\\\\'); break;
          case '/': sb.append('/'); break;
          case 'b': sb.append('\\b'); break;
          case 'f': sb.append('\\f'); break;
          case 'n': sb.append('\\n'); break;
          case 'r': sb.append('\\r'); break;
          case 't': sb.append('\\t'); break;
          case 'u':
            if (c.i + 4 > c.s.length()) throw new IllegalArgumentException("short unicode escape");
            int code = Integer.parseInt(c.s.substring(c.i, c.i + 4), 16);
            sb.append((char) code);
            c.i += 4;
            break;
          default:
            throw new IllegalArgumentException("unsupported JSON escape");
        }
      } else {
        sb.append(ch);
      }
    }
    throw new IllegalArgumentException("unterminated JSON string");
  }
}
`;

const PYTHON_SAMPLE = `"""MyTV 0.9.2 local feasibility probe; standard library only, no network I/O."""
import importlib.util
import json
import os
import platform
import sys
import time

for stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(encoding="utf-8", errors="strict")


def module_present(name):
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def emit(response):
    sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\\n")
    sys.stdout.flush()


def main():
    running = True
    for raw in sys.stdin:
        if not raw.strip():
            continue
        request_id = ""
        try:
            request = json.loads(raw)
            request_id = str(request.get("id", ""))
            method = request.get("method", "")
            text = request.get("text", "")
            ms = float(request.get("ms", 0))
            size = min(int(request.get("size", 0)), 1000000)
            if method in ("echo", "ping"):
                encoded = text.encode("utf-8")
                result = {"text": text, "utf8Bytes": len(encoded), "pid": os.getpid()}
            elif method == "stderr":
                marker = "mytv-stderr-probe:" + ("x" * size)
                sys.stderr.write(marker + "\\n")
                sys.stderr.flush()
                result = {"stderrBytes": len(marker)}
            elif method == "sleep":
                time.sleep(ms / 1000.0)
                result = {"sleptMs": ms}
            elif method == "dependency":
                result = {
                    "executable": sys.executable,
                    "version": platform.python_version(),
                    "flags": {
                        "isolated": bool(sys.flags.isolated),
                        "noSite": bool(sys.flags.no_site),
                        "noUserSite": bool(sys.flags.no_user_site),
                        "dontWriteBytecode": bool(sys.flags.dont_write_bytecode),
                        "safePath": bool(getattr(sys.flags, "safe_path", 0)),
                    },
                    "sysPath": list(sys.path),
                    "prefix": sys.prefix,
                    "basePrefix": sys.base_prefix,
                    "siteLoaded": "site" in sys.modules,
                    "requests": module_present("requests"),
                    "bs4": module_present("bs4"),
                    "lxml": module_present("lxml"),
                    "stdlib": {
                        "json": module_present("json"),
                        "re": module_present("re"),
                        "urllib": module_present("urllib"),
                        "html": module_present("html"),
                    },
                    "envSentinel": os.environ.get("${ENV_SENTINEL_NAME}"),
                }
            elif method == "isolation":
                with open(text, "r", encoding="utf-8") as handle:
                    content = handle.read()
                result = {
                    "content": content,
                    "envSentinel": os.environ.get("${ENV_SENTINEL_NAME}"),
                    "cwd": os.getcwd(),
                }
            elif method == "crash":
                os._exit(7)
            elif method == "shutdown":
                result = {"shutdown": True}
                running = False
            else:
                raise ValueError("unknown method: " + str(method))
            emit({"id": request_id, "ok": True, "result": result})
        except Exception as error:
            emit({"id": request_id, "ok": False, "error": type(error).__name__ + ": " + str(error)})
        if not running:
            break


if __name__ == "__main__":
    main()
`;

const activeSessions = new Set();

class RuntimeProbeError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = "RuntimeProbeError";
    this.kind = kind;
    Object.assign(this, extra);
  }
}

function roundMs(value) {
  return Math.round(value * 10) / 10;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatError(error) {
  if (!error) return "unknown error";
  if (error.kind) return `${error.kind}: ${error.message}`;
  return error.message || String(error);
}

function killSessionSync(session) {
  if (!session?.child || session.exit) return;
  try {
    if (process.platform !== "win32" && session.pid) {
      process.kill(-session.pid, "SIGKILL");
    } else {
      session.child.kill("SIGKILL");
    }
  } catch {
    try { session.child.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

function cleanupActiveSessionsSync() {
  for (const session of activeSessions) killSessionSync(session);
}

process.once("exit", cleanupActiveSessionsSync);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    cleanupActiveSessionsSync();
    process.exit(130);
  });
}

function which(binary) {
  const pathValue = process.env.PATH || "";
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const directories = pathValue.split(path.delimiter);
  // macOS launchers in /usr/bin can lose their JDK when the child
  // environment is narrowed. Resolve the configured toolchain directly.
  if (["java", "javac", "jar"].includes(binary) && path.isAbsolute(process.env.JAVA_HOME || "")) {
    directories.unshift(path.join(process.env.JAVA_HOME, "bin"));
  }
  for (const dir of directories) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, binary + extension);
      try {
        const info = fs.statSync(candidate);
        if (info.isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch { /* continue */ }
    }
  }
  return null;
}

function runTool(command, args, { cwd, env, timeout = 15000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error ? result.error.message : null,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function combinedOutput(result) {
  return `${result.stdout || ""}${result.stderr || ""}`.trim();
}

function firstLine(text) {
  return String(text || "").split(/\r?\n/).find(line => line.trim())?.trim() || "";
}

function createRuntimeDirs(root, name) {
  const dir = path.join(root, name);
  const dirs = {
    dir,
    home: path.join(dir, "home"),
    tmp: path.join(dir, "tmp"),
    work: path.join(dir, "work"),
  };
  for (const value of Object.values(dirs)) fs.mkdirSync(value, { recursive: true });
  return dirs;
}

function buildLeakTestEnv() {
  // Deliberately contains a host sentinel that buildChildEnv() must not inherit.
  return { ...process.env, [ENV_SENTINEL_NAME]: ENV_SENTINEL_VALUE };
}

function buildChildEnv(sourceEnv, dirs) {
  // Explicit allowlist: arbitrary host variables (including the sentinel) are dropped.
  const env = {
    PATH: sourceEnv.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: sourceEnv.LANG || "C.UTF-8",
    LC_ALL: sourceEnv.LC_ALL || "C.UTF-8",
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
  };
  if (process.platform === "win32") {
    env.SYSTEMROOT = sourceEnv.SYSTEMROOT || "";
    env.TEMP = dirs.tmp;
    env.TMP = dirs.tmp;
  }
  return env;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitForPidGone(pid, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(25);
  }
  return !pidAlive(pid);
}

class RuntimeSession {
  constructor({
    label,
    command,
    args,
    cwd,
    env,
    defaultTimeoutMs = 2500,
    maxStderrBytes = STDERR_CAP_BYTES,
    maxStdoutLineBytes = STDOUT_LINE_CAP_BYTES,
  }) {
    this.label = label;
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxStderrBytes = maxStderrBytes;
    this.maxStdoutLineBytes = maxStdoutLineBytes;
    this.pending = new Map();
    this.stdoutBuffer = "";
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrChunks = [];
    this.stderrStoredBytes = 0;
    this.stderrTotalBytes = 0;
    this.stderrTruncated = false;
    this.unsolicited = [];
    this.protocolFailed = false;
    this.lastTimeoutCleanup = null;
    this.child = null;
    this.exit = null;
    this.exitPromise = null;
    this.pid = null;
    this.coldStartMs = null;
  }

  async start(startupTimeoutMs = 5000) {
    const spawnedAt = process.hrtime.bigint();
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.pid = this.child.pid;
    activeSessions.add(this);
    this.exitPromise = new Promise(resolve => {
      this.resolveExit = resolve;
      this.child.once("exit", (code, signal) => {
        this.exit = { code, signal, at: Date.now() };
        activeSessions.delete(this);
        this.rejectAll(new RuntimeProbeError(
          "child-exit",
          `${this.label} exited (code=${code}, signal=${signal})`,
          { code, signal },
        ));
        resolve(this.exit);
      });
    });
    this.child.once("error", error => {
      this.spawnError = error;
      this.rejectAll(new RuntimeProbeError("spawn-error", `${this.label} spawn failed: ${error.message}`));
      if (!this.exit) {
        this.exit = { code: null, signal: null, at: Date.now(), error: error.message };
        activeSessions.delete(this);
        this.resolveExit(this.exit);
      }
    });
    this.child.stdin.on("error", error => { this.stdinError = error; });
    this.child.stdout.on("data", chunk => this.onStdoutChunk(chunk));
    this.child.stderr.on("data", chunk => this.onStderrChunk(chunk));
    const ready = await this.request({ id: "ready", method: "echo", text: "ready" }, startupTimeoutMs);
    this.coldStartMs = Number(process.hrtime.bigint() - spawnedAt) / 1e6;
    return ready;
  }

  onStdoutChunk(chunk) {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    if (Buffer.byteLength(this.stdoutBuffer, "utf8") > this.maxStdoutLineBytes) {
      this.failProtocol("stdout buffer exceeded line cap");
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      let line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line) this.onStdoutLine(line);
      if (this.protocolFailed) return;
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  onStdoutLine(line) {
    if (Buffer.byteLength(line, "utf8") > this.maxStdoutLineBytes) {
      this.failProtocol("stdout line exceeded cap");
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.failProtocol(`invalid JSON on stdout: ${line.slice(0, 120)}`);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.id !== "string") {
      this.failProtocol("stdout message missing string id");
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      this.unsolicited.push(message);
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    const elapsedMs = Number(process.hrtime.bigint() - pending.startedAt) / 1e6;
    pending.resolve({ message, elapsedMs });
  }

  onStderrChunk(chunk) {
    this.stderrTotalBytes += chunk.length;
    const remaining = this.maxStderrBytes - this.stderrStoredBytes;
    if (remaining > 0) {
      const piece = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      this.stderrChunks.push(piece);
      this.stderrStoredBytes += piece.length;
    }
    if (this.stderrTotalBytes > this.stderrStoredBytes) this.stderrTruncated = true;
  }

  stderrText() {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  failProtocol(message) {
    if (this.protocolFailed) return;
    this.protocolFailed = true;
    const error = new RuntimeProbeError("protocol", message);
    this.rejectAll(error);
    void this.killAndWait();
  }

  send(payload, timeoutMs = this.defaultTimeoutMs) {
    if (this.exit) {
      return Promise.reject(new RuntimeProbeError(
        "child-exit",
        `${this.label} is not running`,
        { code: this.exit.code, signal: this.exit.signal },
      ));
    }
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new RuntimeProbeError("stdin-closed", `${this.label} stdin is not writable`));
    }
    const id = String(payload.id ?? "");
    if (!id) return Promise.reject(new Error("request id is required"));
    if (this.pending.has(id)) return Promise.reject(new Error(`duplicate pending request id: ${id}`));
    const startedAt = process.hrtime.bigint();
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.handleTimeout(id, timeoutMs), timeoutMs);
      this.pending.set(id, { resolve, reject, timer, startedAt });
    });
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) clearTimeout(pending.timer);
      this.pending.delete(id);
      return Promise.reject(error);
    }
    return promise.catch(async error => {
      if (error?.kind === "timeout" && this.lastTimeoutCleanup) {
        error.cleanup = await this.lastTimeoutCleanup;
      }
      throw error;
    });
  }

  request(payload, timeoutMs = this.defaultTimeoutMs) {
    return this.send(payload, timeoutMs);
  }

  handleTimeout(id, timeoutMs) {
    if (!this.pending.has(id)) return;
    const error = new RuntimeProbeError("timeout", `request ${id} exceeded ${timeoutMs}ms`, {
      requestId: id,
      timeoutMs,
    });
    this.lastTimeoutCleanup = this.killAndWait();
    this.rejectAll(error);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async killAndWait(forceTimeoutMs = 1500) {
    if (!this.child || this.exit) return this.exit || null;
    let killError = null;
    try {
      if (process.platform !== "win32" && this.pid) {
        process.kill(-this.pid, "SIGKILL");
      } else {
        this.child.kill("SIGKILL");
      }
    } catch (error) {
      if (error.code !== "ESRCH") killError = error.message;
      try {
        this.child.kill("SIGKILL");
      } catch (fallbackError) {
        if (fallbackError.code !== "ESRCH") killError = killError || fallbackError.message;
      }
    }
    if (!this.exit) {
      await Promise.race([this.exitPromise, sleep(forceTimeoutMs)]);
    }
    if (killError) this.lastKillError = killError;
    return this.exit || null;
  }
}

function validateJavaDependency(dep, jarPath, dirs) {
  const classPathEntries = String(dep.classPath || "").split(path.delimiter).filter(Boolean);
  const classPathOnlyProbeJar = classPathEntries.length === 1
    && path.resolve(classPathEntries[0]) === path.resolve(jarPath);
  const missingThirdParty = dep.okhttp3 === false
    && dep.jsoup === false
    && dep.tvboxSpider === false
    && dep.androidWebView === false;
  const envScrubbed = dep.envSentinel === null || dep.envSentinel === undefined;
  const userHomeDiffersFromChildHome = typeof dep.userHome === "string"
    && dep.userHome !== ""
    && dep.userHome !== dirs.home;
  const passed = classPathOnlyProbeJar && missingThirdParty && envScrubbed;
  return {
    passed,
    details: {
      classPathOnlyProbeJar,
      classPathEntries: classPathEntries.map(entry => path.basename(entry)),
      okhttp3Present: dep.okhttp3,
      jsoupPresent: dep.jsoup,
      tvboxSpiderPresent: dep.tvboxSpider,
      androidWebViewPresent: dep.androidWebView,
      envSentinelLeaked: !envScrubbed,
      javaVersion: dep.javaVersion ?? null,
      runtimeVersion: dep.runtimeVersion ?? null,
      userHomeDiffersFromChildHome,
    },
    evidence: { classPathOnlyProbeJar, missingThirdParty, envScrubbed, userHomeDiffersFromChildHome },
  };
}

function validatePythonDependency(dep, dirs) {
  const sysPath = Array.isArray(dep.sysPath) ? dep.sysPath.map(String) : [];
  const flags = dep.flags || {};
  const flagsPass = flags.isolated === true
    && flags.noSite === true
    && flags.noUserSite === true
    && flags.dontWriteBytecode === true;
  const noSitePackages = !sysPath.some(entry => /site-packages|dist-packages/i.test(entry));
  const noThirdParty = dep.requests === false && dep.bs4 === false && dep.lxml === false;
  const stdlibAvailable = dep.stdlib?.json === true
    && dep.stdlib?.re === true
    && dep.stdlib?.urllib === true
    && dep.stdlib?.html === true;
  const siteNotLoaded = dep.siteLoaded === false;
  const envScrubbed = dep.envSentinel === null || dep.envSentinel === undefined;
  const basePrefixMatches = dep.prefix === dep.basePrefix;
  const passed = flagsPass && noSitePackages && noThirdParty && stdlibAvailable && siteNotLoaded && envScrubbed;
  return {
    passed,
    details: {
      pythonVersion: dep.version ?? null,
      flags,
      sysPathEntries: sysPath.length,
      noSitePackages,
      requestsPresent: dep.requests,
      bs4Present: dep.bs4,
      lxmlPresent: dep.lxml,
      stdlibAvailable,
      siteLoaded: dep.siteLoaded,
      envSentinelLeaked: !envScrubbed,
      basePrefixMatches,
    },
    evidence: { flagsPass, noSitePackages, noThirdParty, stdlibAvailable, siteNotLoaded, envScrubbed, basePrefixMatches },
  };
}

async function exerciseRuntime(config) {
  const checks = [];
  const check = (name, passed, details = {}) => {
    checks.push({ name, passed: Boolean(passed), ...details });
  };
  const evidence = {};
  const makeSession = () => new RuntimeSession({
    label: config.label,
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    env: config.env,
    defaultTimeoutMs: 2500,
  });

  let phase1Started = false;
  const s1 = makeSession();
  try {
    let ready;
    try {
      ready = await s1.start(5000);
    } catch (error) {
      check("ready-handshake", false, {
        error: formatError(error),
        stderrPreview: s1.stderrText().slice(0, 240),
      });
      return { checks, evidence };
    }
    phase1Started = true;
    const readyMessage = ready.message;
    check(
      "ready-handshake",
      readyMessage?.ok === true && readyMessage.result?.text === "ready",
      {
        coldStartMs: roundMs(s1.coldStartMs),
        responseMs: roundMs(ready.elapsedMs),
        pid: s1.pid,
      },
    );

    try {
      const unicodeText = '你好 MyTV — "quoted" \\ slash\nline2 😀';
      const response = await s1.request({ id: "echo-unicode", method: "echo", text: unicodeText }, 2500);
      const result = response.message?.result || {};
      const expectedBytes = Buffer.byteLength(unicodeText, "utf8");
      const pass = response.message?.ok === true
        && result.text === unicodeText
        && result.utf8Bytes === expectedBytes
        && result.pid === s1.pid;
      check("echo-unicode", pass, {
        roundtripMs: roundMs(response.elapsedMs),
        utf8Bytes: expectedBytes,
        pidMatched: result.pid === s1.pid,
      });
    } catch (error) {
      check("echo-unicode", false, { error: formatError(error) });
    }

    try {
      const first = s1.send({ id: "pipe-1", method: "echo", text: "frame-one" }, 2500);
      const second = s1.send({ id: "pipe-2", method: "echo", text: "frame-two" }, 2500);
      const [r1, r2] = await Promise.all([first, second]);
      const pass = r1.message?.id === "pipe-1"
        && r1.message?.ok === true
        && r1.message.result?.text === "frame-one"
        && r2.message?.id === "pipe-2"
        && r2.message?.ok === true
        && r2.message.result?.text === "frame-two";
      check("pipelined-frames", pass, {
        response1Ms: roundMs(r1.elapsedMs),
        response2Ms: roundMs(r2.elapsedMs),
      });
    } catch (error) {
      check("pipelined-frames", false, { error: formatError(error) });
    }

    try {
      const stderrResponse = await s1.request({ id: "stderr-probe", method: "stderr", size: 8192 }, 2500);
      const after = await s1.request({ id: "after-stderr", method: "echo", text: "after-stderr" }, 2500);
      const stderr = s1.stderrText();
      const pass = stderrResponse.message?.ok === true
        && after.message?.ok === true
        && after.message.result?.text === "after-stderr"
        && stderr.includes("mytv-stderr-probe:")
        && s1.stderrTruncated === true
        && s1.stderrStoredBytes <= s1.maxStderrBytes;
      check("stderr-bounded-separate", pass, {
        stderrStoredBytes: s1.stderrStoredBytes,
        stderrTotalBytes: s1.stderrTotalBytes,
        stderrTruncated: s1.stderrTruncated,
        capBytes: s1.maxStderrBytes,
        nextRequestMs: roundMs(after.elapsedMs),
      });
    } catch (error) {
      check("stderr-bounded-separate", false, { error: formatError(error) });
    }

    try {
      const depResponse = await s1.request({ id: "dependency", method: "dependency" }, 2500);
      const dep = depResponse.message?.result || {};
      const validation = config.validateDependency(dep);
      evidence.dependency = validation.evidence;
      check("dependency-boundary", depResponse.message?.ok === true && validation.passed, validation.details);
    } catch (error) {
      check("dependency-boundary", false, { error: formatError(error) });
    }

    try {
      const isoResponse = await s1.request(
        { id: "isolation", method: "isolation", text: config.sentinelPath },
        2500,
      );
      const iso = isoResponse.message?.result || {};
      const hostFileReadable = iso.content === SENTINEL_CONTENT;
      const envScrubbed = iso.envSentinel === null || iso.envSentinel === undefined;
      evidence.isolation = {
        envScrubbed,
        hostFileReadable,
        sandboxed: false,
        childCwd: iso.cwd ?? iso.userDir ?? null,
      };
      // Passing this check means "plain subprocess boundary observed as expected",
      // not that OS-level isolation exists. See docs/0.9.2-runtime.md.
      check("plain-process-boundary", hostFileReadable && envScrubbed, {
        hostFileReadable,
        envSentinelLeaked: !envScrubbed,
        sandboxed: false,
      });
    } catch (error) {
      check("plain-process-boundary", false, { error: formatError(error) });
    }

    try {
      const shutdown = await s1.request({ id: "shutdown", method: "shutdown" }, 1500);
      s1.child.stdin.end();
      const exit = await Promise.race([s1.exitPromise, sleep(2000).then(() => null)]);
      if (!exit) await s1.killAndWait();
      check("graceful-shutdown", shutdown.message?.ok === true && exit?.code === 0, {
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
      });
    } catch (error) {
      check("graceful-shutdown", false, { error: formatError(error) });
    }
  } finally {
    if (s1.child && !s1.exit) await s1.killAndWait();
    if (s1.child?.stdin && !s1.child.stdin.destroyed) s1.child.stdin.destroy();
  }

  if (!phase1Started) return { checks, evidence };

  // Phase 2: a request that exceeds the per-request deadline must kill the child.
  const s2 = makeSession();
  try {
    await s2.start(5000);
    const startedAt = process.hrtime.bigint();
    let timeoutError = null;
    try {
      await s2.request({ id: "sleep-timeout", method: "sleep", ms: 3000 }, config.timeoutMs);
    } catch (error) {
      timeoutError = error;
    }
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const pidGone = await waitForPidGone(s2.pid, 1000);
    const timedOut = timeoutError?.kind === "timeout";
    const killed = s2.exit !== null;
    check("timeout-kill", timedOut && killed && pidGone, {
      timeoutMs: config.timeoutMs,
      elapsedMs: roundMs(elapsedMs),
      timedOut,
      childExitCode: s2.exit?.code ?? null,
      childExitSignal: s2.exit?.signal ?? null,
      pidGone,
      error: timeoutError ? formatError(timeoutError) : null,
    });
  } catch (error) {
    check("timeout-kill", false, { error: formatError(error) });
  } finally {
    if (s2.child && !s2.exit) await s2.killAndWait();
    if (s2.child?.stdin && !s2.child.stdin.destroyed) s2.child.stdin.destroy();
  }

  // Phase 3: recover after timeout, detect a child crash, recover after crash.
  const s3 = makeSession();
  let s3Started = false;
  try {
    await s3.start(5000);
    s3Started = true;
    const recovered = await s3.request({ id: "after-timeout", method: "echo", text: "after-timeout" }, 2500);
    check(
      "recovery-after-timeout",
      recovered.message?.ok === true && recovered.message.result?.text === "after-timeout",
      { roundtripMs: roundMs(recovered.elapsedMs) },
    );
    let crashError = null;
    try {
      await s3.request({ id: "crash", method: "crash" }, 1500);
    } catch (error) {
      crashError = error;
    }
    const crashExit = s3.exit;
    check(
      "crash-detection",
      crashError?.kind === "child-exit" && crashExit?.code === 7 && crashExit?.signal === null,
      {
        errorKind: crashError?.kind ?? null,
        exitCode: crashExit?.code ?? null,
        signal: crashExit?.signal ?? null,
      },
    );
  } catch (error) {
    if (!s3Started) check("recovery-after-timeout", false, { error: formatError(error) });
    else check("crash-detection", false, { error: formatError(error) });
  } finally {
    if (s3.child && !s3.exit) await s3.killAndWait();
    if (s3.child?.stdin && !s3.child.stdin.destroyed) s3.child.stdin.destroy();
  }

  const s4 = makeSession();
  try {
    await s4.start(5000);
    const recovered = await s4.request({ id: "after-crash", method: "echo", text: "after-crash" }, 2500);
    check(
      "recovery-after-crash",
      recovered.message?.ok === true && recovered.message.result?.text === "after-crash",
      { roundtripMs: roundMs(recovered.elapsedMs) },
    );
    try {
      await s4.request({ id: "shutdown", method: "shutdown" }, 1500);
      s4.child.stdin.end();
      const exit = await Promise.race([s4.exitPromise, sleep(2000).then(() => null)]);
      if (!exit) await s4.killAndWait();
    } catch { /* ignore shutdown errors after recovery evidence */ }
  } catch (error) {
    check("recovery-after-crash", false, { error: formatError(error) });
  } finally {
    if (s4.child && !s4.exit) await s4.killAndWait();
    if (s4.child?.stdin && !s4.child.stdin.destroyed) s4.child.stdin.destroy();
  }

  return { checks, evidence };
}

function runJavaRuntime(workRoot, sentinelPath, timeoutMs) {
  const result = {
    runtime: "java",
    label: "Java/JAR",
    status: "pending",
    tools: {},
    checks: [],
    evidence: {},
  };
  const java = which("java");
  const javac = which("javac");
  const jar = which("jar");
  result.tools = { java: java || null, javac: javac || null, jar: jar || null };
  if (!java || !javac || !jar) {
    result.status = "skipped";
    result.skipReason = "需要 PATH 中同时存在 java、javac 与 jar";
    return result;
  }
  const javaVersion = runTool(java, ["-version"]);
  const javacVersion = runTool(javac, ["-version"]);
  const jarVersion = runTool(jar, ["--version"]);
  result.tools.javaVersion = firstLine(combinedOutput(javaVersion));
  result.tools.javacVersion = firstLine(combinedOutput(javacVersion));
  result.tools.jarVersion = firstLine(combinedOutput(jarVersion));

  const dirs = createRuntimeDirs(workRoot, "java");
  const classesDir = path.join(dirs.dir, "classes");
  fs.mkdirSync(classesDir, { recursive: true });
  const sourcePath = path.join(dirs.dir, "MyTvRuntimeProbe.java");
  const jarPath = path.join(dirs.dir, "mytv-runtime-probe.jar");
  fs.writeFileSync(sourcePath, JAVA_SAMPLE, "utf8");
  const toolEnv = buildChildEnv(buildLeakTestEnv(), dirs);

  let buildPassed = false;
  try {
    const compile = runTool(
      javac,
      ["--release", "8", "-encoding", "UTF-8", "-d", classesDir, sourcePath],
      { cwd: dirs.work, env: toolEnv },
    );
    if (compile.status !== 0) {
      throw new Error(`javac failed (${compile.status}): ${combinedOutput(compile).slice(0, 400)}`);
    }
    const pack = runTool(
      jar,
      ["cfe", jarPath, "MyTvRuntimeProbe", "-C", classesDir, "."],
      { cwd: dirs.work, env: toolEnv },
    );
    if (pack.status !== 0 || !fs.existsSync(jarPath)) {
      throw new Error(`jar packaging failed (${pack.status}): ${combinedOutput(pack).slice(0, 400)}`);
    }
    const list = runTool(jar, ["tf", jarPath], { cwd: dirs.work, env: toolEnv });
    if (list.status !== 0) {
      throw new Error(`jar listing failed (${list.status}): ${combinedOutput(list).slice(0, 400)}`);
    }
    const entries = list.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const classBytes = fs.readFileSync(path.join(classesDir, "MyTvRuntimeProbe.class"));
    const magic = classBytes.readUInt32BE(0);
    const classMajor = classBytes.readUInt16BE(6);
    const probeClassPattern = /^MyTvRuntimeProbe(?:\$[A-Za-z0-9_]+)*\.class$/;
    const metadataEntries = new Set(["META-INF/", "META-INF/MANIFEST.MF"]);
    const probeClasses = entries.filter(entry => probeClassPattern.test(entry));
    const unexpectedEntries = entries.filter(entry => !metadataEntries.has(entry) && !probeClassPattern.test(entry));
    const jarBytes = fs.statSync(jarPath).size;
    buildPassed = magic === 0xcafebabe
      && classMajor === 52
      && entries.includes("MyTvRuntimeProbe.class")
      && entries.includes("META-INF/MANIFEST.MF")
      && unexpectedEntries.length === 0;
    result.checks.push({
      name: "jar-build-layout",
      passed: buildPassed,
      compileTarget: "release 8 (class major 52)",
      classMajor,
      jarBytes,
      entries,
      probeClasses,
      unexpectedEntries,
    });
    result.evidence.build = {
      compileTarget: "release 8",
      classMajor,
      jarBytes,
      entries,
      onlyProbeEntries: unexpectedEntries.length === 0,
    };
  } catch (error) {
    result.checks.push({ name: "jar-build-layout", passed: false, error: error.message });
    result.status = "failed";
    return result;
  }

  // Deliberately pass a host env containing a sentinel; buildChildEnv() must drop it.
  const childEnv = buildChildEnv(buildLeakTestEnv(), dirs);
  const javaArgs = [
    "-XX:-UsePerfData",
    "-Xmx128m",
    "-Dfile.encoding=UTF-8",
    `-Djava.io.tmpdir=${dirs.tmp}`,
    "-jar",
    jarPath,
  ];
  const config = {
    label: result.label,
    command: java,
    args: javaArgs,
    cwd: dirs.work,
    env: childEnv,
    timeoutMs,
    sentinelPath,
    validateDependency: dep => validateJavaDependency(dep, jarPath, dirs),
  };
  return exerciseRuntime(config).then(suite => {
    result.checks.push(...suite.checks);
    result.evidence = { ...result.evidence, ...suite.evidence, jvmArgs: javaArgs.slice(0, 4) };
    result.status = result.checks.every(check => check.passed) ? "passed" : "failed";
    return result;
  }).catch(error => {
    result.checks.push({ name: "suite-error", passed: false, error: error.message });
    result.status = "failed";
    return result;
  });
}

async function runPythonRuntime(workRoot, sentinelPath, timeoutMs) {
  const result = {
    runtime: "python",
    label: "Python",
    status: "pending",
    tools: {},
    checks: [],
    evidence: {},
  };
  const python = which("python3");
  result.tools.python = python || null;
  if (!python) {
    result.status = "skipped";
    result.skipReason = "PATH 中未找到 python3";
    return result;
  }
  const versionResult = runTool(
    python,
    ["-I", "-S", "-B", "-X", "utf8", "-c", "import platform; print(platform.python_version())"],
    { cwd: workRoot, env: buildChildEnv(buildLeakTestEnv(), createRuntimeDirs(workRoot, "python-version-probe")) },
  );
  result.tools.pythonVersion = firstLine(combinedOutput(versionResult));
  if (versionResult.status !== 0 || !/^3\./.test(result.tools.pythonVersion)) {
    result.status = "failed";
    result.checks.push({
      name: "python-interpreter",
      passed: false,
      error: combinedOutput(versionResult).slice(0, 400),
    });
    return result;
  }

  const dirs = createRuntimeDirs(workRoot, "python");
  const scriptDir = path.join(dirs.dir, "script");
  fs.mkdirSync(scriptDir, { recursive: true });
  const scriptPath = path.join(scriptDir, "probe_spider.py");
  fs.writeFileSync(scriptPath, PYTHON_SAMPLE, "utf8");
  const pythonArgs = ["-I", "-S", "-B", "-X", "utf8", scriptPath];
  // Deliberately pass a host env containing a sentinel; buildChildEnv() must drop it.
  const childEnv = buildChildEnv(buildLeakTestEnv(), dirs);
  const config = {
    label: result.label,
    command: python,
    args: pythonArgs,
    cwd: dirs.work,
    env: childEnv,
    timeoutMs,
    sentinelPath,
    validateDependency: dep => validatePythonDependency(dep, dirs),
  };
  try {
    const suite = await exerciseRuntime(config);
    result.checks.push(...suite.checks);
    const pycacheExists = fs.existsSync(path.join(scriptDir, "__pycache__"));
    const pycFiles = fs.readdirSync(scriptDir).filter(name => name.endsWith(".pyc"));
    const noBytecode = !pycacheExists && pycFiles.length === 0;
    result.checks.push({
      name: "no-bytecode-write",
      passed: noBytecode,
      pycacheExists,
      pycFiles,
    });
    result.evidence = {
      ...result.evidence,
      ...suite.evidence,
      pythonArgs: ["-I", "-S", "-B", "-X", "utf8"],
      noBytecodeWrite: noBytecode,
    };
    result.status = result.checks.every(check => check.passed) ? "passed" : "failed";
    return result;
  } catch (error) {
    result.checks.push({ name: "suite-error", passed: false, error: error.message });
    result.status = "failed";
    return result;
  }
}

function parseArgs(argv) {
  const args = {
    json: false,
    requireAll: false,
    keepTemp: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--require-all") {
      args.requireAll = true;
    } else if (arg === "--keep-temp") {
      args.keepTemp = true;
    } else if (arg === "--timeout-ms") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 50 || value > 10000) {
        throw new Error("--timeout-ms requires an integer between 50 and 10000");
      }
      args.timeoutMs = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-external-runtime.mjs [--json] [--require-all] [--keep-temp] [--timeout-ms N]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function briefDetails(check) {
  const keys = [
    "coldStartMs", "roundtripMs", "responseMs", "elapsedMs", "timeoutMs", "pidGone",
    "exitCode", "signal", "stderrStoredBytes", "stderrTotalBytes", "stderrTruncated",
    "classPathOnlyProbeJar", "okhttp3Present", "jsoupPresent", "tvboxSpiderPresent",
    "androidWebViewPresent", "envSentinelLeaked", "hostFileReadable", "sandboxed",
    "flags", "thirdPartyPresent", "noBytecodeWrite", "pycacheExists",
  ];
  const parts = [];
  for (const key of keys) {
    if (check[key] !== undefined) {
      parts.push(`${key}=${typeof check[key] === "string" ? check[key] : JSON.stringify(check[key])}`);
    }
  }
  if (check.error) parts.push(`error=${check.error}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function printHumanReport(report, tempDir, keepTemp) {
  console.log("MyTV 0.9.2 外部运行器可行性探测");
  console.log(`主机: ${report.host.platform} ${report.host.arch} · Darwin ${report.host.release} · Node ${report.host.node}`);
  console.log("边界: 只运行脚本自写的无网络/无第三方依赖探针；不执行外部插件、不下载软件、不启动常驻服务。");
  if (tempDir) console.log(`临时目录: ${tempDir}${keepTemp ? " (已保留)" : ""}`);
  console.log("");
  for (const key of ["java", "python"]) {
    const runtime = report.runtimes[key];
    console.log(`[${runtime.label}] ${runtime.status.toUpperCase()}`);
    if (runtime.status === "skipped") {
      console.log(`  SKIP ${runtime.skipReason}`);
      console.log("");
      continue;
    }
    if (runtime.tools?.javaVersion) console.log(`  tool: ${runtime.tools.javaVersion}`);
    if (runtime.tools?.javacVersion) console.log(`  tool: ${runtime.tools.javacVersion}`);
    if (runtime.tools?.jarVersion) console.log(`  tool: ${runtime.tools.jarVersion}`);
    if (runtime.tools?.pythonVersion) console.log(`  tool: Python ${runtime.tools.pythonVersion}`);
    for (const check of runtime.checks) {
      console.log(`  ${check.passed ? "PASS" : "FAIL"} ${check.name}${briefDetails(check)}`);
    }
    if (runtime.error) console.log(`  error: ${runtime.error}`);
    console.log("");
  }
  console.log(`Overall: ${report.ok ? "PASS" : "FAIL"}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mytv-external-runtime-"));
  const sentinelPath = path.join(workRoot, "sentinel.txt");
  fs.writeFileSync(sentinelPath, SENTINEL_CONTENT, "utf8");
  const report = {
    host: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      node: process.version,
    },
    policy: {
      externalPluginsExecuted: false,
      networkUsed: false,
      downloads: false,
      longLivedServices: false,
    },
    runtimes: {},
    ok: false,
  };
  try {
    report.runtimes.java = await runJavaRuntime(workRoot, sentinelPath, args.timeoutMs);
    report.runtimes.python = await runPythonRuntime(workRoot, sentinelPath, args.timeoutMs);
    const runtimes = [report.runtimes.java, report.runtimes.python];
    const failed = runtimes.some(runtime => runtime.status === "failed");
    const skipped = runtimes.some(runtime => runtime.status === "skipped");
    report.ok = !failed && (!args.requireAll || !skipped);
    if (args.keepTemp) report.tempDir = workRoot;
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReport(report, args.keepTemp ? workRoot : null, args.keepTemp);
    }
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    if (!args.keepTemp) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
