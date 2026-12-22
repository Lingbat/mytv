import { HttpError } from "./http";

/** Only the small, display-safe subset of HGhub meta returned to callers. */
export type HppMeta = {
  id: string;
  name: string;
  version: string;
  mature?: boolean;
  enabled?: boolean;
};

/** Strict runtime contract accepted by HPP module installation and QuickJS bootstrap. */
export type HppRuntimeMeta = {
  id: string;
  name: string;
  version: string;
  protocol: 1;
  mature: boolean;
};

/** Review metadata allows an omitted mature flag and reports where to add one safely. */
export type HppReviewMeta = {
  id: string;
  name: string;
  version: string;
  protocol: 1;
  mature?: boolean;
  metaInsertOffset: number;
};

export const MAX_HPP_RUNTIME_CODE_BYTES = 256 * 1024;
export const MAX_HPP_PLUGIN_ID_CHARS = 64;
export const MAX_HPP_PLUGIN_NAME_CHARS = 160;
export const MAX_HPP_PLUGIN_VERSION_CHARS = 64;
export const HPP_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const HPP_SEMVER3_PATTERN = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

const MAX_HPP_SCRIPT_BYTES = 1024 * 1024; // 1 MiB, shared with source inspection
const MAX_META_DEPTH = 32;
const MAX_META_NODES = 4096;
const MAX_TEMPLATE_DEPTH = 64;

type LiteralValue = string | number | boolean | null | LiteralValue[] | Map<string, LiteralValue> | { readonly regexLiteral: string };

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
  private inspectModuleExpressions = false;
  private readonly parenStack: boolean[] = [];

  constructor(private readonly text: string) {}

  /** Return the next significant token while safely skipping non-code regions. */
  next(): { kind: "word" | "punct" | "string" | "template" | "number" | "regex"; value: string; start: number; end: number } | null {
    this.skipTrivia();
    if (this.pos >= this.text.length) return null;

    const start = this.pos;
    const ch = this.text[this.pos];

    if (ch === "'" || ch === '"') {
      this.skipQuoted(ch);
      this.pendingControlParen = false;
      this.setRegexContext(false, "<string>");
      return { kind: "string", value: "", start, end: this.pos };
    }
    if (ch === "`") {
      this.skipTemplate();
      this.pendingControlParen = false;
      this.setRegexContext(false, "<template>");
      return { kind: "template", value: this.text.slice(start, this.pos), start, end: this.pos };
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
      return { kind: "word", value, start, end: this.pos };
    }
    if (ch >= "0" && ch <= "9") {
      this.skipNumber();
      this.pendingControlParen = false;
      this.setRegexContext(false, "<number>");
      return { kind: "number", value: this.text.slice(start, this.pos), start, end: this.pos };
    }
    if (ch === "/") {
      if (this.canStartRegex) {
        this.skipRegex();
        this.pendingControlParen = false;
        this.setRegexContext(false, "<regex>");
        return { kind: "regex", value: "", start, end: this.pos };
      }
      this.pos++;
      this.pendingControlParen = false;
      this.setRegexContext(true, "/");
      return { kind: "punct", value: "/", start, end: this.pos };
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
    return { kind: "punct", value: ch, start, end: this.pos };
  }

  /** Check identifiers/escapes inside `${...}` in plugin function bodies. */
  enableModuleExpressionChecks(): void {
    this.inspectModuleExpressions = true;
  }

  /** Reset scanner state at a known top-level boundary (for example after `}`). */
  seek(position: number): void {
    this.pos = position;
    this.canStartRegex = false;
    this.previousToken = "}";
    this.pendingControlParen = false;
    this.parenStack.length = 0;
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
    let previous = "";
    let previousPrevious = "";
    const setPrevious = (value: string): void => {
      previousPrevious = previous;
      previous = value;
    };
    while (this.pos < this.text.length) {
      this.skipTrivia();
      if (this.pos >= this.text.length) break;
      const ch = this.text[this.pos];
      if (this.inspectModuleExpressions && ch === "\\") {
        throw new StaticParseError("escaped identifier is not allowed in template expression");
      }
      if (ch === "'" || ch === '"') {
        this.skipQuoted(ch);
        canStartRegex = false;
        setPrevious("<string>");
        continue;
      }
      if (ch === "`") {
        this.skipTemplate(templateDepth + 1);
        canStartRegex = false;
        setPrevious("<template>");
        continue;
      }
      if (ch === "/" && canStartRegex) {
        this.skipRegex();
        canStartRegex = false;
        setPrevious("<regex>");
        continue;
      }
      if (isIdentifierStart(this.text.charCodeAt(this.pos))) {
        const start = this.pos++;
        while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
        const word = this.text.slice(start, this.pos);
        const memberAccess = previous === "." && previousPrevious !== ".";
        if (
          this.inspectModuleExpressions
          && !memberAccess
          && ["meta", "eval", "Function", "import", "export"].includes(word)
        ) {
          throw new StaticParseError("dynamic module access is not allowed in template expression");
        }
        canStartRegex = ["return", "throw", "case", "delete", "void", "typeof", "new", "in", "of", "yield", "await", "else", "do"].includes(word);
        setPrevious(word);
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
      setPrevious(ch);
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
  private strict = false;
  private allowRegex = false;
  public pos: number;

  constructor(private readonly text: string, start: number) {
    this.pos = start;
  }

  /** Parse a top-level immutable constant initializer: literal values and regex literals only. */
  parseStaticExpression(): number {
    this.allowRegex = true;
    this.parseValue(0);
    return this.pos;
  }

  /** Strict metadata literal: no duplicates, no prototype keys, no template keys. */
  parseStrictRoot(): { value: Map<string, LiteralValue>; end: number } {
    this.strict = true;
    if (this.text[this.pos] !== "{") throw new StaticParseError("meta must be an object literal");
    const value = this.parseValue(0);
    if (!(value instanceof Map)) throw new StaticParseError("meta must be an object literal");
    return { value, end: this.pos };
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
    if (ch === "/" && this.allowRegex) return this.parseRegexLiteral();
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
        if (this.strict) throw new StaticParseError("template keys are not accepted in runtime meta");
        key = this.parseTemplate();
      } else if (this.isWordStart()) {
        key = this.readWord();
      } else {
        throw new StaticParseError("meta object keys must be static");
      }
      if (this.strict && key === "__proto__") {
        throw new StaticParseError("prototype keys are not accepted in runtime meta");
      }

      this.skipTrivia();
      if (this.text[this.pos] !== ":") throw new StaticParseError("meta object property is not static");
      this.pos++;

      const value = this.parseValue(depth + 1);
      if (this.strict && result.has(key)) {
        throw new StaticParseError("duplicate keys are not accepted in runtime meta");
      }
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

  private parseRegexLiteral(): { readonly regexLiteral: string } {
    const start = this.pos;
    let inClass = false;
    let closed = false;
    this.pos++;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        if (this.pos > this.text.length) throw new StaticParseError("unterminated regex escape");
        continue;
      }
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        throw new StaticParseError("unterminated regex literal");
      }
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        this.pos++;
        closed = true;
        break;
      }
      this.pos++;
    }
    if (!closed) throw new StaticParseError("unterminated regex literal");
    const flagsStart = this.pos;
    while (this.pos < this.text.length && isIdentifierPart(this.text.charCodeAt(this.pos))) this.pos++;
    const flags = this.text.slice(flagsStart, this.pos);
    if (!/^[dgimsuvy]*$/.test(flags) || new Set(flags).size !== flags.length || (flags.includes("u") && flags.includes("v"))) {
      throw new StaticParseError("invalid regex flags");
    }
    return { regexLiteral: this.text.slice(start, this.pos) };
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

type ScannedToken = NonNullable<ReturnType<JavaScriptScanner["next"]>>;

function requireTopWord(scanner: JavaScriptScanner, word: string): ScannedToken {
  const token = scanner.next();
  if (!token || token.kind !== "word" || token.value !== word) {
    throw new StaticParseError(`expected ${word}`);
  }
  return token;
}

function requireTopPunct(scanner: JavaScriptScanner, punct: string): ScannedToken {
  const token = scanner.next();
  if (!token || token.kind !== "punct" || token.value !== punct) {
    throw new StaticParseError(`expected ${punct}`);
  }
  return token;
}

function rejectForbiddenFunctionToken(
  token: ScannedToken,
  previous: string,
  memberAccess: boolean,
  following?: ScannedToken | null,
): void {
  // A unicode-escaped identifier would be a separate backslash token in this scanner.
  if (token.kind === "punct" && token.value === "\\") {
    throw new StaticParseError("escaped identifier is not allowed");
  }
  if (token.kind !== "word" || memberAccess) return;
  // `{ meta: ... }` / destructuring uses `meta` as an inert property key.
  // A true member access (obj.meta / obj?.meta) is also inert; every other
  // occurrence (including spread `...meta`) references the module meta binding.
  if (token.value === "meta") {
    const propertyKey = Boolean(
      following
      && following.kind === "punct"
      && following.value === ":"
      && (previous === "{" || previous === ","),
    );
    if (!propertyKey) throw new StaticParseError("dynamic module access is not allowed");
    return;
  }
  if (token.value === "eval" || token.value === "Function"
    || token.value === "import" || token.value === "export") {
    throw new StaticParseError("dynamic module access is not allowed");
  }
}

function readFunctionToken(
  scanner: JavaScriptScanner,
  buffered: { token: ScannedToken | null | undefined },
): ScannedToken | null {
  if (buffered.token !== undefined) {
    const token = buffered.token;
    buffered.token = undefined;
    return token;
  }
  return scanner.next();
}

function scanFunctionParameters(scanner: JavaScriptScanner): void {
  let depth = 1;
  let previous = "(";
  let previousPrevious = "";
  const buffered: { token: ScannedToken | null | undefined } = { token: undefined };
  while (depth > 0) {
    const token = readFunctionToken(scanner, buffered);
    if (!token) throw new StaticParseError("unterminated default function parameters");
    const memberAccess = previous === "." && previousPrevious !== ".";
    let following: ScannedToken | null | undefined;
    if (token.kind === "word" && token.value === "meta" && !memberAccess) {
      following = readFunctionToken(scanner, buffered);
      buffered.token = following;
    }
    rejectForbiddenFunctionToken(token, previous, memberAccess, following);
    if (token.kind === "punct" && token.value === "(") depth++;
    else if (token.kind === "punct" && token.value === ")") depth--;
    previousPrevious = previous;
    previous = token.value;
  }
}

function scanFunctionBody(scanner: JavaScriptScanner): void {
  let depth = 1;
  let previous = "{";
  let previousPrevious = "";
  const buffered: { token: ScannedToken | null | undefined } = { token: undefined };
  while (depth > 0) {
    const token = readFunctionToken(scanner, buffered);
    if (!token) throw new StaticParseError("unterminated default function body");
    const memberAccess = previous === "." && previousPrevious !== ".";
    let following: ScannedToken | null | undefined;
    if (token.kind === "word" && token.value === "meta" && !memberAccess) {
      following = readFunctionToken(scanner, buffered);
      buffered.token = following;
    }
    rejectForbiddenFunctionToken(token, previous, memberAccess, following);
    if (token.kind === "punct" && token.value === "{") depth++;
    else if (token.kind === "punct" && token.value === "}") depth--;
    previousPrevious = previous;
    previous = token.value;
  }
}

function canEndArrowExpression(token: ScannedToken): boolean {
  if (token.kind === "string" || token.kind === "template" || token.kind === "number" || token.kind === "regex") {
    return true;
  }
  if (token.kind === "word") {
    return ![
      "async", "await", "case", "class", "delete", "do", "else", "function", "in",
      "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield",
    ].includes(token.value);
  }
  return token.kind === "punct" && [")", "]", "}"].includes(token.value);
}

function continuesArrowExpression(token: ScannedToken): boolean {
  if (token.kind === "template") return true; // tagged template
  if (token.kind === "word") return token.value === "in" || token.value === "instanceof";
  if (token.kind !== "punct") return false;
  return [".", "(", "[", "?", ":", "+", "-", "*", "/", "%", "=", "<", ">", "&", "|", "^"]
    .includes(token.value);
}

const RUNTIME_RESERVED_BINDINGS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package",
  "private", "protected", "public", "return", "static", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);

function isLineBreakFree(text: string): boolean {
  return !/[\r\n\u2028\u2029]/.test(text);
}

function isForbiddenBindingName(name: string): boolean {
  return RUNTIME_RESERVED_BINDINGS.has(name)
    || name === "meta" || name === "eval" || name === "Function" || name === "arguments";
}

function validateStaticRegexLiteral(raw: string): void {
  const lastSlash = raw.lastIndexOf("/");
  if (lastSlash <= 0) throw new StaticParseError("invalid regex literal");
  const flags = raw.slice(lastSlash + 1);
  if (!/^[dgimsuvy]*$/.test(flags) || new Set(flags).size !== flags.length || (flags.includes("u") && flags.includes("v"))) {
    throw new StaticParseError("invalid regex flags");
  }
}

function isStaticInitializerToken(token: ScannedToken): boolean {
  if (token.kind === "string" || token.kind === "template" || token.kind === "number") return true;
  if (token.kind === "word") return token.value === "true" || token.value === "false" || token.value === "null";
  return token.kind === "punct" && ["{", "[", "+", "-", "."].includes(token.value);
}

/**
 * Strict install/review/runtime admission for an HPP module.
 *
 * Accepted shape is deliberately narrow and evaluation-free at module load:
 *   [immutable static const declarations]
 *   [named top-level helper function declarations]
 *   [const helper = ... block/expression-body arrow declarations]
 *   export const meta = { ...literal fields... };
 *   [immutable static const declarations]
 *   export default [async] function [name](...) { ... }
 * or a block/expression-body arrow factory:
 *   export default [async] (hg) => { ... }
 *   export default [async] (hg) => ({ ... })
 *
 * Every additional top-level declaration must be a `const` initialized by a
 * literal, array/object of literals, regex literal, or a block/expression-body
 * arrow helper, or a statically named ordinary helper function declaration.
 * Arrow bodies are function bodies and are never evaluated during admission.
 * Arbitrary top-level expressions, calls, imports, mutable bindings, extra
 * exports, generators, computed/getter/method/spread metadata, duplicate keys,
 * prototype keys, or references to the module `meta` binding from helpers or
 * the plugin function are rejected. Strings, templates and regex literals are
 * scanned as text and never evaluated by the Worker.
 */
function readHppStrictMeta(input: string, requireMature: boolean): HppReviewMeta {
  if (typeof input !== "string") {
    throw invalidMeta("HPP 插件代码必须为文本");
  }
  if (
    input.length > MAX_HPP_RUNTIME_CODE_BYTES
    || new TextEncoder().encode(input).byteLength > MAX_HPP_RUNTIME_CODE_BYTES
  ) {
    throw new HttpError(413, "hpp_code_too_large", "HPP 插件代码超过 256 KiB 限制");
  }

  let fields: Map<string, LiteralValue>;
  let metaInsertOffset: number | undefined;
  try {
    const scanner = new JavaScriptScanner(input);
    let buffered: ScannedToken | null | undefined;
    const readToken = (): ScannedToken | null => {
      if (buffered !== undefined) {
        const token = buffered;
        buffered = undefined;
        return token;
      }
      return scanner.next();
    };
    const expectWord = (word: string): ScannedToken => {
      const token = readToken();
      if (!token || token.kind !== "word" || token.value !== word) {
        throw new StaticParseError(`expected ${word}`);
      }
      return token;
    };
    const expectPunct = (punct: string): ScannedToken => {
      const token = readToken();
      if (!token || token.kind !== "punct" || token.value !== punct) {
        throw new StaticParseError(`expected ${punct}`);
      }
      return token;
    };
    const finishStatement = (end: number): void => {
      let next = readToken();
      if (next?.kind === "punct" && next.value === ";") {
        next = readToken();
      } else if (next && !/[\r\n\u2028\u2029]/.test(input.slice(end, next.start))) {
        throw new StaticParseError("missing top-level statement boundary");
      }
      buffered = next;
    };

    const declared = new Set<string>();
    const assertAvailableBinding = (name: string, message: string): void => {
      if (isForbiddenBindingName(name) || declared.has(name)) {
        throw new StaticParseError(message);
      }
    };
    const assertArrowParameter = (name: string): void => {
      if (isForbiddenBindingName(name)) {
        throw new StaticParseError("invalid arrow helper parameter");
      }
    };
    const scanArrowExpressionBody = (first: ScannedToken): number => {
      const stack: string[] = [];
      let previous = ">";
      let previousPrevious = "";
      let lastToken: ScannedToken | null = null;
      let token: ScannedToken | null = first;
      while (token) {
        if (!lastToken && token.kind === "punct" && [";", ",", ")", "]", "}"].includes(token.value)) {
          throw new StaticParseError("arrow expression body must start with an expression");
        }
        const lineBreakBefore = lastToken !== null
          && /[\r\n\u2028\u2029]/.test(input.slice(lastToken.end, token.start));
        if (stack.length === 0 && lastToken) {
          if (token.kind === "punct" && token.value === ";") {
            scanner.seek(token.start);
            return lastToken.end;
          }
          if (token.kind === "punct" && token.value === ",") {
            throw new StaticParseError("arrow expression body must not use a top-level comma operator");
          }
          const continues = continuesArrowExpression(token)
            || token.kind === "punct" && token.value === "!"
              && input[token.end] === "=";
          if (canEndArrowExpression(lastToken) && !continues) {
            if (lineBreakBefore) {
              scanner.seek(token.start);
              return lastToken.end;
            }
            throw new StaticParseError("arrow expression body must contain one expression");
          }
        }

        const memberAccess = previous === "." && previousPrevious !== ".";
        let following: ScannedToken | null | undefined;
        if (token.kind === "word" && token.value === "meta" && !memberAccess) {
          following = readToken();
          buffered = following;
        }
        rejectForbiddenFunctionToken(token, previous, memberAccess, following);

        if (token.kind === "punct") {
          if (["(", "[", "{"].includes(token.value)) {
            stack.push(token.value);
          } else if ([")", "]", "}"].includes(token.value)) {
            const expected = token.value === ")" ? "(" : token.value === "]" ? "[" : "{";
            if (stack.pop() !== expected) {
              throw new StaticParseError("unbalanced arrow expression body");
            }
          }
        }
        previousPrevious = previous;
        previous = token.value;
        lastToken = token;
        token = readToken();
      }
      if (stack.length > 0) throw new StaticParseError("unterminated arrow expression body");
      if (!lastToken) throw new StaticParseError("missing arrow expression body");
      return lastToken.end;
    };
    const scanArrowBodyAfterEquals = (arrowStart: ScannedToken): number => {
      const arrowEnd = readToken();
      if (!arrowEnd || arrowEnd.kind !== "punct" || arrowEnd.value !== ">"
        || arrowEnd.start !== arrowStart.start + 1) {
        throw new StaticParseError("arrow helper must use an adjacent =>");
      }
      scanner.enableModuleExpressionChecks();
      const firstBodyToken = readToken();
      if (!firstBodyToken) throw new StaticParseError("unterminated arrow helper");
      if (firstBodyToken.kind === "punct" && firstBodyToken.value === "{") {
        scanFunctionBody(scanner);
        return scanner.pos;
      }
      return scanArrowExpressionBody(firstBodyToken);
    };
    const scanArrowTail = (parameterEnd: number): number => {
      const arrowStart = readToken();
      if (!arrowStart || arrowStart.kind !== "punct" || arrowStart.value !== "=") {
        throw new StaticParseError("arrow helper must use =>");
      }
      if (!isLineBreakFree(input.slice(parameterEnd, arrowStart.start))) {
        throw new StaticParseError("arrow helper must not contain a line break before =>");
      }
      return scanArrowBodyAfterEquals(arrowStart);
    };
    const parseArrowHelper = (initializer: ScannedToken): number => {
      if (initializer.kind === "word" && initializer.value === "async") {
        const afterAsync = readToken();
        if (!afterAsync) throw new StaticParseError("unterminated async arrow helper");
        const asyncEnd = initializer.start + initializer.value.length;
        if (!isLineBreakFree(input.slice(asyncEnd, afterAsync.start))) {
          throw new StaticParseError("async arrow helper must not contain a line break after async");
        }
        if (afterAsync.kind === "punct" && afterAsync.value === "=") {
          // `async => ...` is a synchronous single-parameter arrow whose
          // parameter is literally named `async`.
          return scanArrowBodyAfterEquals(afterAsync);
        }
        if (afterAsync.kind === "word") {
          assertArrowParameter(afterAsync.value);
          return scanArrowTail(afterAsync.end);
        }
        if (afterAsync.kind === "punct" && afterAsync.value === "(") {
          scanner.enableModuleExpressionChecks();
          scanFunctionParameters(scanner);
          return scanArrowTail(scanner.pos);
        }
        throw new StaticParseError("async arrow helper must be a simple arrow function");
      }
      if (initializer.kind === "word") {
        assertArrowParameter(initializer.value);
        return scanArrowTail(initializer.end);
      }
      if (initializer.kind === "punct" && initializer.value === "(") {
        scanner.enableModuleExpressionChecks();
        scanFunctionParameters(scanner);
        return scanArrowTail(scanner.pos);
      }
      throw new StaticParseError("top-level constant initializer is not static or an arrow helper");
    };
    const parseNamedHelperFunction = (): void => {
      const nameToken = readToken();
      if (!nameToken || nameToken.kind !== "word") {
        throw new StaticParseError("named top-level helper function must have a static name");
      }
      assertAvailableBinding(nameToken.value, "invalid or duplicate top-level helper function binding");
      declared.add(nameToken.value);
      expectPunct("(");
      scanner.enableModuleExpressionChecks();
      scanFunctionParameters(scanner);
      expectPunct("{");
      scanFunctionBody(scanner);
    };
    let parsedMeta: Map<string, LiteralValue> | undefined;
    let sawDefault = false;

    while (true) {
      const token = readToken();
      if (!token) break;
      if (token.kind === "punct" && token.value === ";") continue;

      if (token.kind === "word" && token.value === "const") {
        const nameToken = readToken();
        if (!nameToken || nameToken.kind !== "word") {
          throw new StaticParseError("invalid or duplicate top-level static constant binding");
        }
        assertAvailableBinding(nameToken.value, "invalid or duplicate top-level static constant binding");
        declared.add(nameToken.value);
        expectPunct("=");
        const initializer = readToken();
        if (!initializer) throw new StaticParseError("missing static constant initializer");
        let end: number;
        if (initializer.kind === "regex") {
          validateStaticRegexLiteral(input.slice(initializer.start, initializer.end));
          end = initializer.end;
        } else if (isStaticInitializerToken(initializer)) {
          end = new StaticLiteralParser(input, initializer.start).parseStaticExpression();
          scanner.seek(end);
        } else if (initializer.kind === "word" || initializer.kind === "punct" && initializer.value === "(") {
          end = parseArrowHelper(initializer);
        } else {
          throw new StaticParseError("top-level constant initializer is not static");
        }
        finishStatement(end);
        continue;
      }

      if (token.kind === "word" && token.value === "function") {
        parseNamedHelperFunction();
        finishStatement(scanner.pos);
        continue;
      }

      if (token.kind === "word" && token.value === "async") {
        const next = readToken();
        if (!next || next.kind !== "word" || next.value !== "function") {
          throw new StaticParseError("unexpected top-level statement");
        }
        if (!isLineBreakFree(input.slice(token.start + token.value.length, next.start))) {
          throw new StaticParseError("async helper function must not contain a line break after async");
        }
        parseNamedHelperFunction();
        finishStatement(scanner.pos);
        continue;
      }

      if (token.kind === "word" && token.value === "export") {
        const kind = readToken();
        if (kind?.kind === "word" && kind.value === "const") {
          if (parsedMeta) throw new StaticParseError("duplicate meta export");
          expectWord("meta");
          expectPunct("=");
          const open = expectPunct("{");
          const parsed = new StaticLiteralParser(input, open.start).parseStrictRoot();
          parsedMeta = parsed.value;
          metaInsertOffset = open.start + 1;
          scanner.seek(parsed.end);
          finishStatement(parsed.end);
          continue;
        }
        if (kind?.kind === "word" && kind.value === "default") {
          if (sawDefault) throw new StaticParseError("duplicate default export");
          let tokenAfterDefault = readToken();
          if (!tokenAfterDefault) throw new StaticParseError("missing default export");
          if (tokenAfterDefault.kind === "word" && tokenAfterDefault.value === "async") {
            const afterAsync = readToken();
            if (!afterAsync) throw new StaticParseError("unterminated async default export");
            if (!isLineBreakFree(input.slice(tokenAfterDefault.end, afterAsync.start))) {
              throw new StaticParseError("async default export must not contain a line break after async");
            }
            tokenAfterDefault = afterAsync;
          }
          let end: number;
          if (tokenAfterDefault.kind === "word" && tokenAfterDefault.value === "function") {
            tokenAfterDefault = readToken();
            if (tokenAfterDefault?.kind === "punct" && tokenAfterDefault.value === "*") {
              throw new StaticParseError("generator default export is not supported");
            }
            if (tokenAfterDefault?.kind === "word") {
              assertAvailableBinding(tokenAfterDefault.value, "reserved or duplicate default function name");
              declared.add(tokenAfterDefault.value);
              tokenAfterDefault = readToken();
            }
            if (!tokenAfterDefault || tokenAfterDefault.kind !== "punct" || tokenAfterDefault.value !== "(") {
              throw new StaticParseError("default function must have a parameter list");
            }
            scanner.enableModuleExpressionChecks();
            scanFunctionParameters(scanner);
            requireTopPunct(scanner, "{");
            scanFunctionBody(scanner);
            end = scanner.pos;
          } else if (tokenAfterDefault.kind === "word") {
            if (RUNTIME_RESERVED_BINDINGS.has(tokenAfterDefault.value)) {
              throw new StaticParseError("invalid arrow factory parameter");
            }
            rejectForbiddenFunctionToken(tokenAfterDefault, "(", false, null);
            scanner.enableModuleExpressionChecks();
            end = scanArrowTail(tokenAfterDefault.end);
          } else if (tokenAfterDefault.kind === "punct" && tokenAfterDefault.value === "(") {
            scanner.enableModuleExpressionChecks();
            scanFunctionParameters(scanner);
            end = scanArrowTail(scanner.pos);
          } else {
            throw new StaticParseError("default export must be a function declaration or arrow factory");
          }
          sawDefault = true;
          finishStatement(end);
          continue;
        }
        throw new StaticParseError("only meta and default exports are allowed");
      }

      throw new StaticParseError("unexpected top-level statement");
    }

    const resolvedMetaInsertOffset = metaInsertOffset;
    if (!parsedMeta || !sawDefault || resolvedMetaInsertOffset === undefined) {
      throw new StaticParseError("missing meta or default export");
    }
    fields = parsedMeta;
    metaInsertOffset = resolvedMetaInsertOffset;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof StaticParseError) {
      throw invalidMeta("HPP 模块结构不符合受限声明契约：仅允许静态常量、静态辅助函数、字面量 meta 与默认函数或箭头工厂，禁止副作用和动态访问");
    }
    throw error;
  }

  const id = fields.get("id");
  if (typeof id !== "string" || !HPP_PLUGIN_ID_PATTERN.test(id)) {
    throw invalidMeta("HPP meta.id 必须为 1-64 位小写字母数字、点、下划线或连字符，且以字母数字开头");
  }
  const name = fields.get("name");
  if (
    typeof name !== "string"
    || !name
    || name !== name.trim()
    || [...name].length > MAX_HPP_PLUGIN_NAME_CHARS
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)
  ) {
    throw invalidMeta("HPP meta.name 必须为 1-160 个字符的非空无控制字符文本");
  }
  const version = fields.get("version");
  if (
    typeof version !== "string"
    || version.length > MAX_HPP_PLUGIN_VERSION_CHARS
    || !HPP_SEMVER3_PATTERN.test(version)
  ) {
    throw invalidMeta("HPP meta.version 必须为三段数字 semver（如 1.0.0）");
  }
  if (fields.get("protocol") !== 1) {
    throw invalidMeta("HPP meta.protocol 必须严格等于 1");
  }

  const result: HppReviewMeta = { id, name, version, protocol: 1, metaInsertOffset };
  if (fields.has("mature")) {
    const mature = fields.get("mature");
    if (typeof mature !== "boolean") {
      throw invalidMeta("HPP meta.mature 必须是布尔值");
    }
    result.mature = mature;
  } else if (requireMature) {
    throw invalidMeta("HPP meta.mature 必须是布尔值");
  }
  return result;
}

/** Strict runtime metadata: mature is mandatory and must be an explicit boolean. */
export function readHppRuntimeMeta(input: string): HppRuntimeMeta {
  const meta = readHppStrictMeta(input, true);
  return {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    protocol: meta.protocol,
    mature: meta.mature as boolean,
  };
}

/**
 * Review metadata uses the same strict module and field rules as runtime
 * admission, except that an omitted mature flag is returned unset together
 * with an absolute safe insertion offset immediately after meta's `{`.
 * This function never edits or inserts into the source.
 */
export function readHppReviewMeta(input: string): HppReviewMeta {
  return readHppStrictMeta(input, false);
}
