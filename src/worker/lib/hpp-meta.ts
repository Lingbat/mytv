import { HttpError } from "./http";

/** Only the small, display-safe subset of HGhub meta returned to callers. */
export type HppMeta = {
  id: string;
  name: string;
  version: string;
  mature?: boolean;
  enabled?: boolean;
};

const MAX_HPP_SCRIPT_BYTES = 1024 * 1024; // 1 MiB, shared with source inspection
const MAX_META_DEPTH = 32;
const MAX_META_NODES = 4096;
const MAX_TEMPLATE_DEPTH = 64;

type LiteralValue = string | number | boolean | null | LiteralValue[] | Map<string, LiteralValue>;

class StaticParseError extends Error {}

function invalidMeta(message: string): HttpError {
  return new HttpError(422, "invalid_hpp_meta", message);
}

function isIdentifierStart(code: number): boolean {
  return code === 36 || code === 95 || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127;
}

function isIdentifierPart(code: number): boolean {
  return isIdentifierStart(code) || (code >= 48 && code <= 57);
}

function isWhitespaceOrBom(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12
    || code === 0xfeff || code === 0xa0 || code === 0x2028 || code === 0x2029;
}

function isNumberCharacter(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
    || code === 95 || code === 120 || code === 88 || code === 111 || code === 79 || code === 110
    || code === 46 || code === 43 || code === 45;
}

class JavaScriptScanner {
  pos = 0;
  private canStartRegex = true;
  private previousToken = "";
  private pendingControlParen = false;
  private readonly parenStack: boolean[] = [];

  constructor(private readonly text: string) {}

  /** Return the next significant token while safely skipping non-code regions. */
  next(): { kind: "word" | "punct" | "string" | "template" | "number" | "regex"; value: string; start: number } | null {
    this.skipTrivia();
    if (this.pos >= this.text.length) return null;

    const start = this.pos;
    const ch = this.text[this.pos];

    if (ch === "'" || ch === '"') {
      this.skipQuoted(ch);
      this.pendingControlParen = false;
      this.setRegexContext(false, "<string>");
      return { kind: "string", value: "", start };
    }
    if (ch === "`") {
      this.skipTemplate();
      this.pendingControlParen = false;
      this.setRegexContext(false, "<template>");
      return { kind: "template", value: "", start };
    }
    if (isIdentifierStart(this.text.charCodeAt(this.pos))) {
      this.pos++;
      while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
      const value = this.text.slice(start, this.pos);
      this.pendingControlParen = ["if", "while", "for", "with"].includes(value);
      this.setRegexContext(
        ["await", "case", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"].includes(value),
        value,
      );
      return { kind: "word", value, start };
    }
    if (ch >= "0" && ch <= "9") {
      this.skipNumber();
      this.pendingControlParen = false;
      this.setRegexContext(false, "<number>");
      return { kind: "number", value: this.text.slice(start, this.pos), start };
    }
    if (ch === "/") {
      if (this.canStartRegex) {
        this.skipRegex();
        this.pendingControlParen = false;
        this.setRegexContext(false, "<regex>");
        return { kind: "regex", value: "", start };
      }
      this.pos++;
      this.pendingControlParen = false;
      this.setRegexContext(true, "/");
      return { kind: "punct", value: "/", start };
    }

    this.pos++;
    if (ch === "(") {
      this.parenStack.push(this.pendingControlParen);
      this.pendingControlParen = false;
      this.setRegexContext(true, ch);
    } else if (ch === ")") {
      const closesControl = this.parenStack.pop() ?? false;
      this.pendingControlParen = false;
      // A statement after `if (...)`, `while (...)`, etc. may begin with `/regex/`.
      this.setRegexContext(closesControl, ch);
    } else {
      this.pendingControlParen = false;
      this.setRegexContext(ch !== "]" && ch !== "}", ch);
    }
    return { kind: "punct", value: ch, start };
  }

  private setRegexContext(canStartRegex: boolean, token: string): void {
    this.canStartRegex = canStartRegex;
    this.previousToken = token;
  }

  /** Skip one numeric literal without consuming operators that follow it. */
  private skipNumber(): void {
    const isDigit = (ch: string) => ch >= "0" && ch <= "9";
    const isHex = (ch: string) => isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
    if (this.text[this.pos] === "0") {
      const prefix = this.text[this.pos + 1]?.toLowerCase();
      if (prefix === "x" || prefix === "b" || prefix === "o") {
        this.pos += 2;
        while (this.pos < this.text.length && (this.text[this.pos] === "_" || isHex(this.text[this.pos]))) this.pos++;
        return;
      }
    }
    while (this.pos < this.text.length && (isDigit(this.text[this.pos]) || this.text[this.pos] === "_")) this.pos++;
    if (this.text[this.pos] === ".") {
      this.pos++;
      while (this.pos < this.text.length && (isDigit(this.text[this.pos]) || this.text[this.pos] === "_")) this.pos++;
    }
    if (this.text[this.pos] === "e" || this.text[this.pos] === "E") {
      this.pos++;
      if (this.text[this.pos] === "+" || this.text[this.pos] === "-") this.pos++;
      while (this.pos < this.text.length && (isDigit(this.text[this.pos]) || this.text[this.pos] === "_")) this.pos++;
    }
  }

  private skipTrivia(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (isWhitespaceOrBom(this.text.charCodeAt(this.pos))) {
        this.pos++;
        continue;
      }
      if (this.pos === 0 && ch === "#" && this.text[1] === "!") {
        this.skipLineComment(2);
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "/") {
        this.skipLineComment(2);
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "*") {
        const end = this.text.indexOf("*/", this.pos + 2);
        if (end < 0) throw new StaticParseError("unterminated block comment");
        this.pos = end + 2;
        continue;
      }
      break;
    }
  }

  private skipLineComment(offset: number): void {
    this.pos += offset;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") break;
      this.pos++;
    }
  }

  private skipQuoted(quote: string): void {
    this.pos++;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        if (this.pos > this.text.length) throw new StaticParseError("unterminated escape");
        continue;
      }
      if (ch === quote) {
        this.pos++;
        return;
      }
      if (ch === "\n" || ch === "\r") throw new StaticParseError("unterminated string");
      this.pos++;
    }
    throw new StaticParseError("unterminated string");
  }

  private skipTemplate(depth = 0): void {
    if (depth > MAX_TEMPLATE_DEPTH) throw new StaticParseError("template nesting is too deep");
    this.pos++;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        if (this.pos > this.text.length) throw new StaticParseError("unterminated template escape");
        continue;
      }
      if (ch === "`") {
        this.pos++;
        return;
      }
      if (ch === "$" && this.text[this.pos + 1] === "{") {
        this.pos += 2;
        this.skipTemplateExpression(depth + 1);
        continue;
      }
      this.pos++;
    }
    throw new StaticParseError("unterminated template literal");
  }

  private skipTemplateExpression(templateDepth: number): void {
    let depth = 1;
    let canStartRegex = true;
    while (this.pos < this.text.length) {
      this.skipTrivia();
      if (this.pos >= this.text.length) break;
      const ch = this.text[this.pos];
      if (ch === "'" || ch === '"') {
        this.skipQuoted(ch);
        canStartRegex = false;
        continue;
      }
      if (ch === "`") {
        this.skipTemplate(templateDepth + 1);
        canStartRegex = false;
        continue;
      }
      if (ch === "/" && canStartRegex) {
        this.skipRegex();
        canStartRegex = false;
        continue;
      }
      if (isIdentifierStart(this.text.charCodeAt(this.pos))) {
        const start = this.pos++;
        while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
        const word = this.text.slice(start, this.pos);
        canStartRegex = ["return", "throw", "case", "delete", "void", "typeof", "new", "in", "of", "yield", "await", "else", "do"].includes(word);
        continue;
      }
      this.pos++;
      if (ch === "{") {
        depth++;
        canStartRegex = true;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) return;
        canStartRegex = false;
      } else {
        canStartRegex = ch !== ")" && ch !== "]" && ch !== "}" && ch !== ".";
      }
    }
    throw new StaticParseError("unterminated template expression");
  }

  private skipRegex(): void {
    this.pos++;
    let inClass = false;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        if (this.pos > this.text.length) throw new StaticParseError("unterminated regex escape");
        continue;
      }
      if (ch === "\n" || ch === "\r") throw new StaticParseError("unterminated regex");
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        this.pos++;
        while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
        return;
      }
      this.pos++;
    }
    throw new StaticParseError("unterminated regex");
  }

  get lastToken(): string {
    return this.previousToken;
  }
}

function isClearlyNonScript(input: string): boolean {
  let i = 0;
  while (i < input.length && isWhitespaceOrBom(input.charCodeAt(i))) i++;
  if (i >= input.length) return true;
  const ch = input[i];
  if (ch === "<" || ch === "{" || ch === "[") return true;
  const head = input.slice(i, i + 8).toUpperCase();
  if (head.startsWith("#EXTM3U") || head.startsWith("#EXTINF")) return true;
  return false;
}

function scanForMetaObject(input: string): number | null {
  if (isClearlyNonScript(input)) return null;

  const scanner = new JavaScriptScanner(input);
  let state: "idle" | "afterExport" | "afterConst" | "afterMeta" | "afterEquals" = "idle";
  let sawExport = false;
  let sawModuleSyntax = false;
  let importStage = 0;
  let moduleStage = 0;
  let exportsPending = false;
  let definePluginPending = false;

  try {
    while (true) {
      const previous = scanner.lastToken;
      const token = scanner.next();
      if (!token) break;

      // Recognize other JS module/plugin forms only so we can reject them with
      // a useful 422 error when no static `export const meta` exists.
      if (importStage === 1) {
        if (token.kind === "string" || token.kind === "punct" && ["(", "{", "*", "="].includes(token.value)) {
          sawModuleSyntax = true;
          importStage = 0;
        } else if (token.kind === "word") {
          importStage = 2;
        } else {
          importStage = 0;
        }
      } else if (importStage === 2) {
        if (token.kind === "punct" && [",", "{", "*", "="].includes(token.value)
          || token.kind === "word" && token.value === "from") {
          sawModuleSyntax = true;
        }
        importStage = 0;
      }
      if (token.kind === "word" && token.value === "import" && previous !== ".") importStage = 1;

      if (moduleStage === 1) {
        moduleStage = token.kind === "punct" && token.value === "." ? 2 : 0;
      } else if (moduleStage === 2) {
        if (token.kind === "word" && token.value === "exports") sawModuleSyntax = true;
        moduleStage = 0;
      }
      if (token.kind === "word" && token.value === "module" && previous !== ".") moduleStage = 1;

      if (exportsPending) {
        if (token.kind === "punct" && token.value === ".") sawModuleSyntax = true;
        exportsPending = false;
      }
      if (token.kind === "word" && token.value === "exports" && previous !== ".") exportsPending = true;

      if (definePluginPending) {
        if (token.kind === "punct" && token.value === "(") sawModuleSyntax = true;
        definePluginPending = false;
      }
      if (token.kind === "word" && token.value === "definePlugin" && previous !== ".") definePluginPending = true;

      if (state === "idle") {
        if (token.kind === "word" && token.value === "export" && previous !== ".") {
          state = "afterExport";
        }
        continue;
      }
      if (state === "afterExport") {
        if (token.kind === "word" && token.value === "const") {
          sawExport = true;
          state = "afterConst";
        } else if (
          token.kind === "punct" && (token.value === "{" || token.value === "*")
          || token.kind === "word" && [
            "abstract", "async", "class", "declare", "default", "enum", "function", "interface",
            "let", "namespace", "type", "var",
          ].includes(token.value)
        ) {
          sawExport = true;
          state = "idle";
        } else {
          // A property or method named "export" is ordinary JavaScript, not a module export.
          state = "idle";
        }
        continue;
      }
      if (state === "afterConst") {
        if (token.kind === "word" && token.value === "meta") {
          state = "afterMeta";
        } else {
          // Any other exported binding is still a module and therefore a suspected plugin.
          state = "idle";
        }
        continue;
      }
      if (state === "afterMeta") {
        if (token.kind === "punct" && token.value === "=") {
          state = "afterEquals";
        } else {
          throw new StaticParseError("meta export is not a plain object binding");
        }
        continue;
      }
      // afterEquals
      if (token.kind === "punct" && token.value === "{") return token.start;
      throw new StaticParseError("meta export is not an object literal");
    }
  } catch (error) {
    if (!(error instanceof StaticParseError)) throw error;
    if (sawExport || sawModuleSyntax || state !== "idle") {
      throw invalidMeta("HGhub 插件 meta 声明不完整或包含无法静态识别的表达式");
    }
    return null;
  }

  if (sawExport || sawModuleSyntax || state !== "idle") {
    throw invalidMeta("疑似 HGhub 插件，但缺少可静态识别的 export const meta = { ... } 声明");
  }
  return null;
}

class StaticLiteralParser {
  private readonly nodes = { count: 0 };
  public pos: number;

  constructor(private readonly text: string, start: number) {
    this.pos = start;
  }

  parseRoot(): Map<string, LiteralValue> {
    const value = this.parseValue(0);
    if (!(value instanceof Map)) throw new StaticParseError("meta must be an object literal");
    const end = this.pos;
    this.skipTrivia();
    // Reject expressions that use a literal as their first operand. Allow
    // semicolon-free declarations followed by another statement on a new line.
    if (this.pos < this.text.length && this.text[this.pos] !== ";") {
      const newline = /[\r\n\u2028\u2029]/.test(this.text.slice(end, this.pos));
      if (!newline || !isIdentifierStart(this.text.charCodeAt(this.pos))
        || /^(?:in|instanceof)\b/.test(this.text.slice(this.pos, this.pos + 12))) {
        throw new StaticParseError("dynamic meta expression");
      }
    }
    return value;
  }

  private parseValue(depth: number): LiteralValue {
    this.skipTrivia();
    if (depth > MAX_META_DEPTH) throw new StaticParseError("meta nesting is too deep");
    this.nodes.count++;
    if (this.nodes.count > MAX_META_NODES) throw new StaticParseError("meta contains too many values");

    const ch = this.text[this.pos];
    if (ch === "{") return this.parseObject(depth);
    if (ch === "[") return this.parseArray(depth);
    if (ch === "'" || ch === '"') return this.parseString(ch);
    if (ch === "`") return this.parseTemplate();
    if (ch === "-" || ch === "+" || ch === "." || (ch >= "0" && ch <= "9")) return this.parseNumber();
    if (this.isWordStart()) {
      const word = this.readWord();
      if (word === "true") return true;
      if (word === "false") return false;
      if (word === "null") return null;
      throw new StaticParseError("dynamic identifier in meta");
    }
    throw new StaticParseError("unsupported value in meta");
  }

  private parseObject(depth: number): Map<string, LiteralValue> {
    const result = new Map<string, LiteralValue>();
    this.pos++;
    this.skipTrivia();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return result;
    }

    while (this.pos < this.text.length) {
      this.skipTrivia();
      const ch = this.text[this.pos];
      let key: string;
      if (ch === "'" || ch === '"') {
        key = this.parseString(ch);
      } else if (ch === "`") {
        key = this.parseTemplate();
      } else if (this.isWordStart()) {
        key = this.readWord();
      } else {
        throw new StaticParseError("meta object keys must be static");
      }

      this.skipTrivia();
      if (this.text[this.pos] !== ":") throw new StaticParseError("meta object property is not static");
      this.pos++;

      const value = this.parseValue(depth + 1);
      // Match ordinary JavaScript object-literal semantics for duplicate keys.
      result.set(key, value);

      this.skipTrivia();
      const separator = this.text[this.pos];
      if (separator === "}") {
        this.pos++;
        return result;
      }
      if (separator !== ",") throw new StaticParseError("expected comma in meta object");
      this.pos++;
      this.skipTrivia();
      if (this.text[this.pos] === "}") {
        this.pos++;
        return result;
      }
    }
    throw new StaticParseError("unterminated meta object");
  }

  private parseArray(depth: number): LiteralValue[] {
    const result: LiteralValue[] = [];
    this.pos++;
    this.skipTrivia();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return result;
    }

    while (this.pos < this.text.length) {
      result.push(this.parseValue(depth + 1));
      this.skipTrivia();
      const separator = this.text[this.pos];
      if (separator === "]") {
        this.pos++;
        return result;
      }
      if (separator !== ",") throw new StaticParseError("expected comma in meta array");
      this.pos++;
      this.skipTrivia();
      if (this.text[this.pos] === "]") {
        this.pos++;
        return result;
      }
    }
    throw new StaticParseError("unterminated meta array");
  }

  private parseString(quote: string): string {
    this.pos++;
    let out = "";
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === quote) {
        this.pos++;
        return out;
      }
      if (ch === "\n" || ch === "\r") throw new StaticParseError("newline in string literal");
      if (ch === "\\") {
        const decoded = this.readEscape();
        if (decoded !== null) out += decoded;
        continue;
      }
      out += ch;
      this.pos++;
    }
    throw new StaticParseError("unterminated string literal");
  }

  private parseTemplate(): string {
    this.pos++;
    let out = "";
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "`") {
        this.pos++;
        return out;
      }
      if (ch === "$" && this.text[this.pos + 1] === "{") {
        throw new StaticParseError("template interpolation is dynamic");
      }
      if (ch === "\\") {
        const decoded = this.readEscape();
        if (decoded !== null) out += decoded;
        continue;
      }
      out += ch;
      this.pos++;
    }
    throw new StaticParseError("unterminated template literal");
  }

  /** Returns null for a line continuation, otherwise the decoded character(s). */
  private readEscape(): string | null {
    this.pos++; // backslash
    if (this.pos >= this.text.length) throw new StaticParseError("unterminated escape sequence");
    const ch = this.text[this.pos++];
    switch (ch) {
      case "\n":
      case "\u2028":
      case "\u2029":
        return null;
      case "\r":
        if (this.text[this.pos] === "\n") this.pos++;
        return null;
      case "b": return "\b";
      case "f": return "\f";
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "v": return "\v";
      case "0": return "\0";
      case "x": return String.fromCharCode(this.readHex(2));
      case "u": {
        if (this.text[this.pos] === "{") {
          this.pos++;
          const start = this.pos;
          while (this.pos < this.text.length && this.pos - start < 6 && /[0-9a-fA-F]/.test(this.text[this.pos])) this.pos++;
          if (this.pos === start || this.text[this.pos] !== "}") throw new StaticParseError("invalid unicode escape");
          const codePoint = Number.parseInt(this.text.slice(start, this.pos), 16);
          this.pos++;
          if (codePoint > 0x10ffff) throw new StaticParseError("invalid unicode code point");
          return String.fromCodePoint(codePoint);
        }
        return String.fromCharCode(this.readHex(4));
      }
      default:
        return ch;
    }
  }

  private readHex(length: number): number {
    const value = this.text.slice(this.pos, this.pos + length);
    if (value.length !== length || !/^[0-9a-fA-F]+$/.test(value)) {
      throw new StaticParseError("invalid hexadecimal escape");
    }
    this.pos += length;
    return Number.parseInt(value, 16);
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.text[this.pos] === "+" || this.text[this.pos] === "-") this.pos++;
    while (this.pos < this.text.length && isNumberCharacter(this.text.charCodeAt(this.pos))) this.pos++;
    const raw = this.text.slice(start, this.pos);
    const normalized = raw.replace(/_/g, "");
    if (!/^[+-]?(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(normalized)) {
      throw new StaticParseError("invalid number literal");
    }
    const value = Number(normalized);
    if (!Number.isFinite(value)) throw new StaticParseError("invalid number literal");
    return value;
  }

  private isWordStart(): boolean {
    return this.pos < this.text.length && isIdentifierStart(this.text.charCodeAt(this.pos));
  }

  private readWord(): string {
    const start = this.pos++;
    while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
    return this.text.slice(start, this.pos);
  }

  private skipTrivia(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (isWhitespaceOrBom(this.text.charCodeAt(this.pos))) {
        this.pos++;
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "/") {
        this.pos += 2;
        while (this.pos < this.text.length) {
          const next = this.text[this.pos];
          if (next === "\n" || next === "\r" || next === "\u2028" || next === "\u2029") break;
          this.pos++;
        }
        continue;
      }
      if (ch === "/" && this.text[this.pos + 1] === "*") {
        const end = this.text.indexOf("*/", this.pos + 2);
        if (end < 0) throw new StaticParseError("unterminated comment in meta");
        this.pos = end + 2;
        continue;
      }
      break;
    }
  }
}

function requireString(fields: Map<string, LiteralValue>, key: "id" | "name" | "version"): string {
  const value = fields.get(key);
  if (typeof value !== "string" || !value.trim()) {
    throw invalidMeta("HGhub 插件 meta 必须包含有效的 id、name 和 version 字符串");
  }
  return value;
}

function optionalBoolean(fields: Map<string, LiteralValue>, key: "mature" | "enabled"): boolean | undefined {
  if (!fields.has(key)) return undefined;
  const value = fields.get(key);
  if (typeof value !== "boolean") {
    throw invalidMeta("HGhub 插件 meta 的 mature、enabled 必须是布尔值");
  }
  return value;
}

/**
 * Read static `export const meta = { ... }` metadata from an HGhub plugin.
 * JS is scanned as text only and is never evaluated. Non-script content returns null.
 */
export function readHppMeta(input: string): HppMeta | null {
  if (typeof input !== "string") return null;
  if (input.length > MAX_HPP_SCRIPT_BYTES || new TextEncoder().encode(input).byteLength > MAX_HPP_SCRIPT_BYTES) {
    throw new HttpError(413, "hpp_plugin_too_large", "插件内容超过 1 MiB 限制");
  }

  let objectStart: number | null;
  try {
    objectStart = scanForMetaObject(input);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof StaticParseError) {
      throw invalidMeta("HGhub 插件 meta 声明不完整或包含无法静态识别的表达式");
    }
    throw error;
  }
  if (objectStart === null) return null;

  let fields: Map<string, LiteralValue>;
  try {
    fields = new StaticLiteralParser(input, objectStart).parseRoot();
  } catch (error) {
    if (error instanceof StaticParseError) {
      throw invalidMeta("HGhub 插件 meta 声明不完整或包含无法静态识别的表达式");
    }
    throw error;
  }

  const result: HppMeta = {
    id: requireString(fields, "id"),
    name: requireString(fields, "name"),
    version: requireString(fields, "version"),
  };
  const mature = optionalBoolean(fields, "mature");
  const enabled = optionalBoolean(fields, "enabled");
  if (mature !== undefined) result.mature = mature;
  if (enabled !== undefined) result.enabled = enabled;
  return result;
}
