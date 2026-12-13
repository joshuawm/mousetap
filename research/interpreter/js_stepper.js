// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Zero-dependency, MV3 CSP-safe (no eval / no new Function) JavaScript parser &
// async line-stepping interpreter for LeetCode solutions.
//
// Interpreter notes:
//  - Expressions that cannot pause (no calls / new / yield / destructuring
//    assignment) are evaluated on a synchronous fast path (#evalFast); the rest
//    go through the async slow path, which is what allows breakpoints inside
//    callbacks, getters, constructors and generator bodies.
//  - Array/Map/Set/String methods that take user callbacks (sort, map, filter,
//    reduce, forEach, ...) are re-implemented as interpreted (steppable) loops
//    so user callbacks can be awaited.
//  - Classes, `new` on user functions, per-iteration `for (let ...)` bindings,
//    finally-block override semantics, labeled statements and generators are
//    implemented per spec (see test suite).

import { buildCallPlan } from "../../src/protocol/problem_spec.js";
import { createLcRuntime } from "../../src/protocol/lc_runtime.js";

export class TreeNode {
  constructor(val = 0, left = null, right = null) {
    this.val = val;
    this.left = left;
    this.right = right;
  }
}

export class ListNode {
  constructor(val = 0, next = null) {
    this.val = val;
    this.next = next;
  }
}

class ReturnSignal {
  constructor(value) {
    this.value = value;
  }
}
class BreakSignal {
  constructor(label = null) {
    this.label = label;
  }
}
class ContinueSignal {
  constructor(label = null) {
    this.label = label;
  }
}
// A userland `throw` travels as a completion-record signal so that
// finally-blocks can override it (bug 5 semantics).
class ThrowSignal {
  constructor(value) {
    this.value = value;
  }
}
// Thrown by the synchronous fast path when it hits something that must be
// evaluated on the async path (accessors, null derefs, ...). The async wrapper
// catches it and re-evaluates the node slowly.
class NotSimpleError extends Error {
  constructor() {
    super("not-simple");
  }
}
class AbortDebugError extends Error {
  constructor() {
    super("Debug session stopped");
    this.isAbort = true;
  }
}

// Symbols / registry used by the interpreter ----------------------------------

const SUPER_HOME = Symbol("lcSuperHome"); // env: prototype the current method was defined on
const CTOR_CLASS = Symbol("lcCtorClass"); // env: class record whose constructor is running
const NATIVE_SUPER_DONE = Symbol("lcNativeSuperDone"); // env: native super already constructed `this`
const GEN_STATE = Symbol("lcGenState"); // env: generator driver inside a generator body
const PRIVATE_SYMS = new Map(); // '#name' -> shared Symbol

function privSym(name) {
  let s = PRIVATE_SYMS.get(name);
  if (!s) {
    s = Symbol(name);
    PRIVATE_SYMS.set(name, s);
  }
  return s;
}

function isUserCallable(v) {
  return !!(v && (v.__lcUserFn || v.__lcBoundFn || v.__lcUserGen));
}

// ============================================================================
// Tokenizer
// ============================================================================

const KEYWORDS = new Set([
  "var", "let", "const", "function", "return", "if", "else", "while", "do",
  "for", "of", "in", "break", "continue", "new", "typeof", "void", "delete",
  "instanceof", "true", "false", "null", "undefined", "try", "catch", "finally",
  "throw", "this", "class", "extends", "super", "yield",
  "switch", "case", "default",
]);

const MULTI_OPS = [
  "===", "!==", ">>>", "...", "==", "!=", "<=", ">=", "&&", "||", "??",
  "**", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "++", "--", "=>", "?.",
];

function tokenize(src) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const len = src.length;

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < len && src[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }

    // Number literal
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i;
      const startLine = line;
      if (ch === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) i++;
      } else {
        while (i < len && /[0-9_]/.test(src[i])) i++;
        if (src[i] === "." && src[i + 1] !== ".") {
          i++;
          while (i < len && /[0-9_]/.test(src[i])) i++;
        }
        if (src[i] === "e" || src[i] === "E") {
          i++;
          if (src[i] === "+" || src[i] === "-") i++;
          while (i < len && /[0-9_]/.test(src[i])) i++;
        }
      }
      const raw = src.slice(start, i).replace(/_/g, "");
      tokens.push({ type: "number", value: Number(raw), line: startLine });
      continue;
    }

    // String literal (' or ")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let out = "";
      while (i < len && src[i] !== quote) {
        if (src[i] === "\\") {
          i++;
          const esc = src[i++];
          if (esc === "n") out += "\n";
          else if (esc === "t") out += "\t";
          else if (esc === "r") out += "\r";
          else if (esc === "\\") out += "\\";
          else if (esc === "'") out += "'";
          else if (esc === '"') out += '"';
          else if (esc === "0") out += "\0";
          else out += esc ?? "";
        } else {
          if (src[i] === "\n") line++;
          out += src[i++];
        }
      }
      if (src[i] !== quote) throw new SyntaxError(`Unterminated string on line ${startLine}`);
      i++;
      tokens.push({ type: "string", value: out, line: startLine });
      continue;
    }

    // Template literal (`...${expr}...`)
    if (ch === "`") {
      const startLine = line;
      i++;
      const parts = [];
      let cur = "";
      while (i < len && src[i] !== "`") {
        if (src[i] === "\\") {
          i++;
          const esc = src[i++];
          if (esc === "n") cur += "\n";
          else if (esc === "t") cur += "\t";
          else if (esc === "r") cur += "\r";
          else cur += esc ?? "";
        } else if (src[i] === "$" && src[i + 1] === "{") {
          parts.push({ kind: "str", value: cur });
          cur = "";
          i += 2;
          let depth = 1;
          const exprStart = i;
          while (i < len && depth > 0) {
            if (src[i] === "{") depth++;
            else if (src[i] === "}") depth--;
            if (depth > 0) {
              if (src[i] === "\n") line++;
              i++;
            }
          }
          parts.push({ kind: "expr", value: src.slice(exprStart, i) });
          i++; // skip '}'
        } else {
          if (src[i] === "\n") line++;
          cur += src[i++];
        }
      }
      if (src[i] !== "`") throw new SyntaxError(`Unterminated template literal on line ${startLine}`);
      i++;
      parts.push({ kind: "str", value: cur });
      tokens.push({ type: "template", value: parts, line: startLine });
      continue;
    }

    // Private-name (#foo) or identifier / keyword
    if (ch === "#" && /[a-zA-Z_$]/.test(src[i + 1] || "")) {
      const start = i;
      const startLine = line;
      i++;
      while (i < len && /[a-zA-Z0-9_$]/.test(src[i])) i++;
      tokens.push({ type: "ident", value: src.slice(start, i), line: startLine });
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < len && /[a-zA-Z0-9_$]/.test(src[i])) i++;
      const word = src.slice(start, i);
      tokens.push({
        type: KEYWORDS.has(word) ? "kw" : "ident",
        value: word,
        line: startLine,
      });
      continue;
    }

    // Multi-char operators
    let matchedOp = null;
    for (const op of MULTI_OPS) {
      if (src.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ type: "op", value: matchedOp, line });
      i += matchedOp.length;
      continue;
    }

    // Regex literal: a '/' that cannot be a division operator (i.e. it does
    // not follow an expression-ending token).
    if (ch === "/" && regexAllowed(tokens)) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < len) {
        const c = src[j];
        if (c === "\\") { j += 2; continue; }
        if (c === "\n") break;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { ok = true; j++; break; }
        j++;
      }
      if (ok) {
        const body = src.slice(i + 1, j - 1); // j points just past the closing '/'
        let flags = "";
        while (j < len && /[a-z]/.test(src[j])) flags += src[j++];
        tokens.push({ type: "regex", value: new RegExp(body, flags), line: startLine });
        i = j;
        continue;
      }
    }

    // Single-char punctuation/operators
    if ("(){}[];,.:?+-*/%<>=!&|^~".includes(ch)) {
      tokens.push({ type: "op", value: ch, line });
      i++;
      continue;
    }

    throw new SyntaxError(`Unexpected character '${ch}' on line ${line}`);
  }

  tokens.push({ type: "eof", value: "", line });
  return tokens;
}

// A '/' starts a regex literal unless the previous token can end an
// expression (identifier, literal, ')', ']', etc.).
function regexAllowed(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === "ident" || prev.type === "number" || prev.type === "string" || prev.type === "template" || prev.type === "regex") {
    return false;
  }
  if (prev.type === "kw" && !["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "do", "else", "yield"].includes(prev.value)) {
    // e.g. `true / 2`, `this / x` — division
    return ["true", "false", "null", "undefined", "this", "super"].includes(prev.value) ? false : true;
  }
  if (prev.type === "op") {
    // These operators end an expression; '/' is division after them.
    if ([")", "]", "}"].includes(prev.value)) return false;
    return true;
  }
  return true;
}

// ============================================================================
// Recursive-Descent Parser
// ============================================================================

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.pos + offset] || this.tokens[this.tokens.length - 1];
  }

  next() {
    return this.tokens[this.pos++];
  }

  match(type, value) {
    const t = this.peek();
    if (t.type === type && (value === undefined || t.value === value)) {
      this.pos++;
      return t;
    }
    return null;
  }

  expect(type, value) {
    const t = this.match(type, value);
    if (!t) {
      const got = this.peek();
      throw new SyntaxError(
        `Expected ${value ?? type} but got '${got.value || got.type}' on line ${got.line}`
      );
    }
    return t;
  }

  consumeSemi() {
    this.match("op", ";");
  }

  parseProgram() {
    const body = [];
    while (this.peek().type !== "eof") {
      body.push(this.parseStatement());
    }
    return { type: "Program", body, line: 1 };
  }

  parseExpressionOnly() {
    const expr = this.parseExpression();
    return expr;
  }

  parseStatement() {
    const t = this.peek();
    if (t.type === "op" && t.value === ";") {
      this.next();
      return { type: "Empty", line: t.line };
    }
    if (t.type === "op" && t.value === "{") {
      return this.parseBlock();
    }
    // Labeled statement:  ident : stmt   (or a: b: for(...) ...)
    if (t.type === "ident" && this.peek(1).type === "op" && this.peek(1).value === ":") {
      const labels = [];
      while (
        this.peek().type === "ident" &&
        this.peek(1).type === "op" &&
        this.peek(1).value === ":"
      ) {
        labels.push(this.next().value);
        this.next(); // ':'
      }
      const stmt = this.parseStatement();
      if (
        stmt.type === "For" || stmt.type === "While" || stmt.type === "DoWhile" ||
        stmt.type === "ForOf" || stmt.type === "ForIn" || stmt.type === "Switch"
      ) {
        stmt.labels = [...labels, ...(stmt.labels || [])];
        return stmt;
      }
      return { type: "Labeled", labels, body: stmt, line: t.line };
    }
    if (t.type === "kw") {
      if (t.value === "var" || t.value === "let" || t.value === "const") {
        return this.parseVarDecl(true);
      }
      if (t.value === "function") return this.parseFunctionDecl();
      if (t.value === "class") return this.parseClass(false);
      if (t.value === "return") return this.parseReturn();
      if (t.value === "if") return this.parseIf();
      if (t.value === "while") return this.parseWhile();
      if (t.value === "do") return this.parseDoWhile();
      if (t.value === "for") return this.parseFor();
      if (t.value === "break") {
        this.next();
        let label = null;
        if (this.peek().type === "ident") label = this.next().value;
        this.consumeSemi();
        return { type: "Break", label, line: t.line };
      }
      if (t.value === "continue") {
        this.next();
        let label = null;
        if (this.peek().type === "ident") label = this.next().value;
        this.consumeSemi();
        return { type: "Continue", label, line: t.line };
      }
      if (t.value === "throw") {
        this.next();
        const arg = this.parseExpression();
        this.consumeSemi();
        return { type: "Throw", arg, line: t.line };
      }
      if (t.value === "try") return this.parseTry();
      if (t.value === "switch") return this.parseSwitch();
      if (t.value === "case" || t.value === "default") {
        throw new SyntaxError(`'${t.value}' can only appear inside a switch statement (line ${t.line})`);
      }
    }
    // async/await (contextual keywords — tokenized as identifiers)
    if (t.type === "ident" && t.value === "await") {
      throw new SyntaxError("async/await is not supported in BrowserJS mode");
    }
    if (t.type === "ident" && t.value === "async") {
      if (this.peek(1).type === "kw" && this.peek(1).value === "function") {
        throw new SyntaxError("async/await is not supported in BrowserJS mode");
      }
      const nx = this.peek(1);
      if (
        (nx.type === "ident" &&
          this.peek(2).type === "op" && this.peek(2).value === "(" &&
          this.#asyncArrowAhead(2)) ||
        (nx.type === "op" && nx.value === "(" && this.#asyncArrowAhead(1)) ||
        (nx.type === "ident" && this.peek(2).type === "op" && this.peek(2).value === "=>")
      ) {
        throw new SyntaxError("async/await is not supported in BrowserJS mode");
      }
    }

    const expr = this.parseExpression();
    this.consumeSemi();
    return { type: "ExprStmt", expr, line: t.line };
  }

  parseBlock() {
    const open = this.expect("op", "{");
    const body = [];
    while (this.peek().type !== "eof" && !(this.peek().type === "op" && this.peek().value === "}")) {
      body.push(this.parseStatement());
    }
    this.expect("op", "}");
    return { type: "Block", body, line: open.line };
  }

  startsMemberKey(tok) {
    // token that can start a class member key after `static` / `get` / `set`
    if (tok.type === "ident" || tok.type === "string" || tok.type === "number") return true;
    if (tok.type === "op" && (tok.value === "[" || tok.value === "*")) return true;
    return false;
  }

  parseClass(isExpr) {
    const kw = this.expect("kw", "class");
    let name = null;
    if (this.peek().type === "ident") name = this.next().value;
    let superClass = null;
    if (this.match("kw", "extends")) {
      superClass = this.parseCallAndMember();
    }
    this.expect("op", "{");
    const members = [];
    while (!(this.peek().type === "op" && this.peek().value === "}")) {
      if (this.match("op", ";")) continue;
      const line = this.peek().line;
      let isStatic = false;
      if (
        this.peek().type === "ident" && this.peek().value === "static" &&
        this.startsMemberKey(this.peek(1))
      ) {
        isStatic = true;
        this.next();
      }
      // static initializer block
      if (isStatic && this.peek().type === "op" && this.peek().value === "{") {
        const block = this.parseBlock();
        members.push({ kind: "staticBlock", block, line });
        continue;
      }
      let kind = "method";
      if (
        this.peek().type === "ident" && (this.peek().value === "get" || this.peek().value === "set") &&
        this.startsMemberKey(this.peek(1))
      ) {
        kind = this.next().value; // 'get' | 'set'
      }
      let isGenerator = false;
      if (this.match("op", "*")) isGenerator = true;
      let computed = false;
      let keyExpr = null;
      let key = null;
      let isPrivate = false;
      if (this.match("op", "[")) {
        computed = true;
        keyExpr = this.parseAssignment();
        this.expect("op", "]");
      } else {
        const kt = this.next();
        key = String(kt.value);
        if (typeof key === "string" && key.startsWith("#")) isPrivate = true;
      }
      if (this.peek().type === "op" && this.peek().value === "(") {
        const params = this.parseParamList();
        const body = this.parseBlock();
        members.push({
          kind: isGenerator ? "generator" : kind,
          isStatic, computed, keyExpr, key, isPrivate, params, body, line,
        });
      } else {
        let init = null;
        if (this.match("op", "=")) init = this.parseAssignment();
        this.consumeSemi();
        members.push({ kind: "field", isStatic, computed, keyExpr, key, isPrivate, init, line });
      }
    }
    this.expect("op", "}");
    return { type: isExpr ? "ClassExpr" : "ClassDecl", name, superClass, members, line: kw.line };
  }

  parsePattern() {
    const t = this.peek();
    if (t.type === "op" && t.value === "[") {
      this.next();
      const elements = [];
      while (!(this.peek().type === "op" && this.peek().value === "]")) {
        if (this.match("op", ",")) {
          elements.push(null);
          continue;
        }
        if (this.match("op", "...")) {
          elements.push({ type: "RestPattern", name: this.expect("ident").value });
          break;
        }
        elements.push(this.parsePattern());
        let defaultValue = null;
        if (this.match("op", "=")) defaultValue = this.parseAssignment();
        elements.push({ type: "DefaultPattern", target: elements.pop(), defaultValue });
        if (!this.match("op", ",")) break;
      }
      this.expect("op", "]");
      return { type: "ArrayPattern", elements };
    }
    if (t.type === "op" && t.value === "{") {
      this.next();
      const props = [];
      while (!(this.peek().type === "op" && this.peek().value === "}")) {
        // rest element: ...rest
        if (this.match("op", "...")) {
          props.push({ key: this.expect("ident").value, target: { type: "RestPatternObj", name: "" }, rest: true });
          const last = props[props.length - 1];
          last.target = { type: "IdentPattern", name: last.key };
          break;
        }
        let key;
        if (this.peek().type === "string" || this.peek().type === "number") {
          key = String(this.next().value);
        } else {
          key = this.expect("ident").value;
        }
        let target = { type: "IdentPattern", name: key.replace(/^#/, "") };
        if (this.match("op", ":")) {
          target = this.parsePattern();
        }
        let defaultValue = null;
        if (this.match("op", "=")) defaultValue = this.parseAssignment();
        props.push({ key, target, defaultValue });
        if (!this.match("op", ",")) break;
      }
      this.expect("op", "}");
      return { type: "ObjectPattern", props };
    }
    const id = this.expect("ident");
    return { type: "IdentPattern", name: id.value };
  }

  parseVarDecl(eatSemi) {
    const kw = this.next();
    const decls = [];
    do {
      const pattern = this.parsePattern();
      let init = null;
      if (this.match("op", "=")) {
        init = this.parseAssignment();
      }
      decls.push({ pattern, init });
    } while (this.match("op", ","));
    if (eatSemi) this.consumeSemi();
    return { type: "VarDecl", kind: kw.value, decls, line: kw.line };
  }

  parseParamList() {
    this.expect("op", "(");
    const params = [];
    while (!(this.peek().type === "op" && this.peek().value === ")")) {
      let rest = false;
      if (this.match("op", "...")) rest = true;
      const pattern = this.parsePattern();
      let defaultVal = null;
      if (!rest && this.match("op", "=")) {
        defaultVal = this.parseAssignment();
      }
      params.push({ pattern, rest, defaultVal });
      if (!this.match("op", ",")) break;
    }
    this.expect("op", ")");
    return params;
  }

  parseFunctionDecl() {
    const kw = this.expect("kw", "function");
    const isGenerator = !!this.match("op", "*");
    const name = this.expect("ident").value;
    const params = this.parseParamList();
    const body = this.parseBlock();
    return { type: "FuncDecl", name, params, body, isGenerator, line: kw.line };
  }

  parseReturn() {
    const kw = this.expect("kw", "return");
    const next = this.peek();
    if (
      next.type === "eof" ||
      (next.type === "op" && (next.value === ";" || next.value === "}")) ||
      next.line > kw.line
    ) {
      this.consumeSemi();
      return { type: "Return", value: null, line: kw.line };
    }
    const value = this.parseExpression();
    this.consumeSemi();
    return { type: "Return", value, line: kw.line };
  }

  parseIf() {
    const kw = this.expect("kw", "if");
    this.expect("op", "(");
    const test = this.parseExpression();
    this.expect("op", ")");
    const consequent = this.parseStatement();
    let alternate = null;
    if (this.match("kw", "else")) {
      alternate = this.parseStatement();
    }
    return { type: "If", test, consequent, alternate, line: kw.line };
  }

  parseWhile() {
    const kw = this.expect("kw", "while");
    this.expect("op", "(");
    const test = this.parseExpression();
    this.expect("op", ")");
    const body = this.parseStatement();
    return { type: "While", test, body, line: kw.line };
  }

  parseDoWhile() {
    const kw = this.expect("kw", "do");
    const body = this.parseStatement();
    this.expect("kw", "while");
    this.expect("op", "(");
    const test = this.parseExpression();
    this.expect("op", ")");
    this.consumeSemi();
    return { type: "DoWhile", body, test, line: kw.line };
  }

  parseFor() {
    const kw = this.expect("kw", "for");
    this.expect("op", "(");
    let init = null;
    if (!(this.peek().type === "op" && this.peek().value === ";")) {
      if (this.peek().type === "kw" && (this.peek().value === "var" || this.peek().value === "let" || this.peek().value === "const")) {
        const kind = this.next().value;
        const pattern = this.parsePattern();
        if (this.match("kw", "of")) {
          const iterable = this.parseExpression();
          this.expect("op", ")");
          const body = this.parseStatement();
          return { type: "ForOf", kind, pattern, iterable, body, line: kw.line };
        }
        if (this.match("kw", "in")) {
          const object = this.parseExpression();
          this.expect("op", ")");
          const body = this.parseStatement();
          return { type: "ForIn", kind, pattern, object, body, line: kw.line };
        }
        let firstInit = null;
        if (this.match("op", "=")) firstInit = this.parseAssignment();
        const decls = [{ pattern, init: firstInit }];
        while (this.match("op", ",")) {
          const p = this.parsePattern();
          let v = null;
          if (this.match("op", "=")) v = this.parseAssignment();
          decls.push({ pattern: p, init: v });
        }
        init = { type: "VarDecl", kind, decls, line: kw.line };
      } else {
        init = this.parseExpression();
      }
    }
    this.expect("op", ";");
    let test = null;
    if (!(this.peek().type === "op" && this.peek().value === ";")) {
      test = this.parseExpression();
    }
    this.expect("op", ";");
    let update = null;
    if (!(this.peek().type === "op" && this.peek().value === ")")) {
      update = this.parseExpression();
    }
    this.expect("op", ")");
    const body = this.parseStatement();
    return { type: "For", init, test, update, body, line: kw.line };
  }

  parseTry() {
    const kw = this.expect("kw", "try");
    const block = this.parseBlock();
    let catchParam = null;
    let catchBlock = null;
    let finallyBlock = null;
    if (this.match("kw", "catch")) {
      if (this.match("op", "(")) {
        catchParam = this.peek().type === "ident" ? this.next().value : null;
        this.expect("op", ")");
      }
      catchBlock = this.parseBlock();
    }
    if (this.match("kw", "finally")) {
      finallyBlock = this.parseBlock();
    }
    return { type: "Try", block, catchParam, catchBlock, finallyBlock, line: kw.line };
  }

  parseSwitch() {
    const kw = this.expect("kw", "switch");
    this.expect("op", "(");
    const discriminant = this.parseExpression();
    this.expect("op", ")");
    this.expect("op", "{");
    const cases = [];
    while (!(this.peek().type === "op" && this.peek().value === "}")) {
      const line = this.peek().line;
      if (this.match("kw", "case")) {
        const test = this.parseExpression();
        this.expect("op", ":");
        const body = [];
        while (
          this.peek().type !== "eof" &&
          !(this.peek().type === "op" && this.peek().value === "}") &&
          !(this.peek().type === "kw" && (this.peek().value === "case" || this.peek().value === "default"))
        ) {
          body.push(this.parseStatement());
        }
        cases.push({ kind: "case", test, body, line });
      } else if (this.match("kw", "default")) {
        this.expect("op", ":");
        const body = [];
        while (
          this.peek().type !== "eof" &&
          !(this.peek().type === "op" && this.peek().value === "}") &&
          !(this.peek().type === "kw" && (this.peek().value === "case" || this.peek().value === "default"))
        ) {
          body.push(this.parseStatement());
        }
        cases.push({ kind: "default", test: null, body, line });
      } else {
        const got = this.peek();
        throw new SyntaxError(`Expected 'case' or 'default' but got '${got.value || got.type}' on line ${got.line}`);
      }
    }
    this.expect("op", "}");
    return { type: "Switch", discriminant, cases, line: kw.line };
  }

  parseExpression() {
    let expr = this.parseAssignment();
    while (this.match("op", ",")) {
      const right = this.parseAssignment();
      expr = { type: "Sequence", exprs: expr.type === "Sequence" ? [...expr.exprs, right] : [expr, right], line: expr.line };
    }
    return expr;
  }

  parseAssignment() {
    // async arrows / async function expressions are not supported
    if (this.peek().type === "ident" && this.peek().value === "async") {
      if (this.peek(1).type === "kw" && this.peek(1).value === "function") {
        throw new SyntaxError("async/await is not supported in BrowserJS mode");
      }
      const nx = this.peek(1);
      if (
        (nx.type === "ident" && this.peek(2).type === "op" && this.peek(2).value === "=>") ||
        (nx.type === "ident" && this.peek(2).type === "op" && this.peek(2).value === "(" && this.#asyncArrowAhead(2)) ||
        (nx.type === "op" && nx.value === "(" && this.#asyncArrowAhead(1))
      ) {
        throw new SyntaxError("async/await is not supported in BrowserJS mode");
      }
    }
    // await is a reserved word in async context — always unsupported here
    if (this.peek().type === "ident" && this.peek().value === "await") {
      throw new SyntaxError("async/await is not supported in BrowserJS mode");
    }
    // yield / yield* expr  (also `yield;` with no operand)
    if (this.peek().type === "kw" && this.peek().value === "yield") {
      const t = this.next();
      const delegate = !!this.match("op", "*");
      const nx = this.peek();
      const startsExpr =
        nx.type === "ident" || nx.type === "number" || nx.type === "string" || nx.type === "template" ||
        (nx.type === "kw" && ["true", "false", "null", "undefined", "this", "function", "class", "new", "typeof", "yield"].includes(nx.value)) ||
        (nx.type === "op" && ["(", "[", "{", "!", "-", "+", "~"].includes(nx.value));
      let arg = null;
      if (startsExpr && nx.line === t.line) arg = this.parseAssignment();
      return { type: "Yield", arg, delegate, line: t.line };
    }

    // Check for arrow function: ident => ... or (...) => ...
    const arrow = this.tryParseArrow();
    if (arrow) return arrow;

    const left = this.parseConditional();
    const t = this.peek();
    if (t.type === "op" && ["=", "+=", "-=", "*=", "/=", "%="].includes(t.value)) {
      this.next();
      const right = this.parseAssignment();
      return { type: "Assign", op: t.value, left, right, line: left.line };
    }
    return left;
  }

  tryParseArrow() {
    const saved = this.pos;
    const t = this.peek();
    try {
      if (t.type === "ident" && this.peek(1).type === "op" && this.peek(1).value === "=>") {
        this.next();
        this.next();
        const body = this.peek().type === "op" && this.peek().value === "{"
          ? this.parseBlock()
          : this.parseAssignment();
        return {
          type: "ArrowFunc",
          params: [{ pattern: { type: "IdentPattern", name: t.value }, rest: false, defaultVal: null }],
          body,
          line: t.line,
        };
      }
      if (t.type === "op" && t.value === "(") {
        const params = this.parseParamList();
        if (this.match("op", "=>")) {
          const body = this.peek().type === "op" && this.peek().value === "{"
            ? this.parseBlock()
            : this.parseAssignment();
          return { type: "ArrowFunc", params, body, line: t.line };
        }
      }
    } catch {
      // Backtrack
    }
    this.pos = saved;
    return null;
  }

  parseConditional() {
    let expr = this.parseNullish();
    if (this.match("op", "?")) {
      const consequent = this.parseAssignment();
      this.expect("op", ":");
      const alternate = this.parseAssignment();
      return { type: "Conditional", test: expr, consequent, alternate, line: expr.line };
    }
    return expr;
  }

  parseNullish() {
    let left = this.parseLogicalOr();
    while (this.match("op", "??")) {
      left = { type: "Logical", op: "??", left, right: this.parseLogicalOr(), line: left.line };
    }
    return left;
  }

  parseLogicalOr() {
    let left = this.parseLogicalAnd();
    while (this.match("op", "||")) {
      left = { type: "Logical", op: "||", left, right: this.parseLogicalAnd(), line: left.line };
    }
    return left;
  }

  parseLogicalAnd() {
    let left = this.parseBitOr();
    while (this.match("op", "&&")) {
      left = { type: "Logical", op: "&&", left, right: this.parseBitOr(), line: left.line };
    }
    return left;
  }

  parseBitOr() {
    let left = this.parseBitXor();
    while (this.match("op", "|")) {
      left = { type: "Binary", op: "|", left, right: this.parseBitXor(), line: left.line };
    }
    return left;
  }

  parseBitXor() {
    let left = this.parseBitAnd();
    while (this.match("op", "^")) {
      left = { type: "Binary", op: "^", left, right: this.parseBitAnd(), line: left.line };
    }
    return left;
  }

  parseBitAnd() {
    let left = this.parseEquality();
    while (this.match("op", "&")) {
      left = { type: "Binary", op: "&", left, right: this.parseEquality(), line: left.line };
    }
    return left;
  }

  parseEquality() {
    let left = this.parseRelational();
    while (this.peek().type === "op" && ["==", "!=", "===", "!=="].includes(this.peek().value)) {
      const op = this.next().value;
      left = { type: "Binary", op, left, right: this.parseRelational(), line: left.line };
    }
    return left;
  }

  parseRelational() {
    let left = this.parseShift();
    while (
      (this.peek().type === "op" && ["<", "<=", ">", ">="].includes(this.peek().value)) ||
      (this.peek().type === "kw" && (this.peek().value === "in" || this.peek().value === "instanceof"))
    ) {
      const op = this.next().value;
      left = { type: "Binary", op, left, right: this.parseShift(), line: left.line };
    }
    return left;
  }

  parseShift() {
    let left = this.parseAdditive();
    while (this.peek().type === "op" && ["<<", ">>", ">>>"].includes(this.peek().value)) {
      const op = this.next().value;
      left = { type: "Binary", op, left, right: this.parseAdditive(), line: left.line };
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.peek().type === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const op = this.next().value;
      left = { type: "Binary", op, left, right: this.parseMultiplicative(), line: left.line };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parsePower();
    while (this.peek().type === "op" && ["*", "/", "%"].includes(this.peek().value)) {
      const op = this.next().value;
      left = { type: "Binary", op, left, right: this.parsePower(), line: left.line };
    }
    return left;
  }

  parsePower() {
    let left = this.parseUnary();
    if (this.match("op", "**")) {
      left = { type: "Binary", op: "**", left, right: this.parsePower(), line: left.line };
    }
    return left;
  }

  parseUnary() {
    const t = this.peek();
    if (t.type === "op" && ["!", "-", "+", "~", "++", "--"].includes(t.value)) {
      this.next();
      const arg = this.parseUnary();
      if (t.value === "++" || t.value === "--") {
        return { type: "Update", op: t.value, prefix: true, arg, line: t.line };
      }
      return { type: "Unary", op: t.value, arg, line: t.line };
    }
    if (t.type === "kw" && ["typeof", "void", "delete"].includes(t.value)) {
      this.next();
      return { type: "Unary", op: t.value, arg: this.parseUnary(), line: t.line };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let expr = this.parseCallAndMember();
    const t = this.peek();
    if (t.type === "op" && (t.value === "++" || t.value === "--") && t.line === expr.line) {
      this.next();
      return { type: "Update", op: t.value, prefix: false, arg: expr, line: t.line };
    }
    return expr;
  }

  parseCallAndMember() {
    let expr;
    if (this.match("kw", "new")) {
      const line = this.tokens[this.pos - 1].line;
      let callee = this.parsePrimary();
      while (this.match("op", ".")) {
        const prop = this.next().value;
        callee = { type: "Member", object: callee, prop, computed: false, optional: false, line };
      }
      const args = this.peek().type === "op" && this.peek().value === "(" ? this.parseArgs() : [];
      expr = { type: "New", callee, args, line };
    } else {
      expr = this.parsePrimary();
    }

    while (true) {
      if (this.match("op", ".")) {
        const propTok = this.next();
        const prop = propTok.value;
        const isPrivate = propTok.type === "ident" && typeof prop === "string" && prop.startsWith("#");
        expr = { type: "Member", object: expr, prop, computed: false, optional: false, private: isPrivate, line: expr.line };
      } else if (this.match("op", "?.")) {
        if (this.match("op", "[")) {
          const prop = this.parseExpression();
          this.expect("op", "]");
          expr = { type: "Member", object: expr, prop, computed: true, optional: true, line: expr.line };
        } else if (this.peek().type === "op" && this.peek().value === "(") {
          const args = this.parseArgs();
          expr = { type: "Call", callee: expr, args, optional: true, line: expr.line };
        } else {
          const propTok2 = this.next();
          const prop2 = propTok2.value;
          const isPriv2 = propTok2.type === "ident" && typeof prop2 === "string" && prop2.startsWith("#");
          expr = { type: "Member", object: expr, prop: prop2, computed: false, optional: true, private: isPriv2, line: expr.line };
        }
      } else if (this.match("op", "[")) {
        const prop = this.parseExpression();
        this.expect("op", "]");
        expr = { type: "Member", object: expr, prop, computed: true, optional: false, line: expr.line };
      } else if (this.peek().type === "op" && this.peek().value === "(") {
        const args = this.parseArgs();
        expr = { type: "Call", callee: expr, args, optional: false, line: expr.line };
      } else {
        break;
      }
    }
    return expr;
  }

  parseArgs() {
    this.expect("op", "(");
    const args = [];
    while (!(this.peek().type === "op" && this.peek().value === ")")) {
      if (this.match("op", "...")) {
        args.push({ type: "Spread", arg: this.parseAssignment() });
      } else {
        args.push(this.parseAssignment());
      }
      if (!this.match("op", ",")) break;
    }
    this.expect("op", ")");
    return args;
  }

  parseObjectMethodRest(key, computed, keyExpr, line) {
    // helper for method shorthand / accessors in object literals
    const params = this.parseParamList();
    const body = this.parseBlock();
    return { kind: "method", computed, keyExpr, key, params, body, line };
  }

  // After seeing `async` at `startPos`, decide whether an async arrow follows:
  // async <ident> ( ... ) =>  |  async ( ... ) =>
  hasArrowAhead(startPos) {
    let pos = startPos;
    let depth = 0;
    while (pos < this.tokens.length) {
      const tok = this.tokens[pos];
      if (tok.type === "op" && tok.value === "(") depth++;
      else if (tok.type === "op" && tok.value === ")") {
        depth--;
        if (depth === 0) {
          const nx = this.tokens[pos + 1];
          return !!nx && nx.type === "op" && nx.value === "=>";
        }
      } else if (tok.type === "eof") return false;
      pos++;
    }
    return false;
  }

  // Is an async arrow next, with `async` at this.pos? (checks `=>` after the
  // matching close paren)
  #asyncArrowAhead(openParenOffset) {
    return this.hasArrowAhead(this.pos + openParenOffset);
  }

  parsePrimary() {
    const t = this.peek();

    if (t.type === "ident" && t.value === "await") {
      throw new SyntaxError("async/await is not supported in BrowserJS mode");
    }
    if (t.type === "ident" && t.value === "async" &&
      this.peek(1).type === "kw" && this.peek(1).value === "function") {
      throw new SyntaxError("async/await is not supported in BrowserJS mode");
    }

    if (t.type === "number" || t.type === "string") {
      this.next();
      return { type: "Literal", value: t.value, line: t.line };
    }
    if (t.type === "regex") {
      this.next();
      return { type: "Literal", value: t.value, line: t.line };
    }
    if (t.type === "template") {
      this.next();
      const parts = t.value.map((p) =>
        p.kind === "str"
          ? { kind: "str", value: p.value }
          : { kind: "expr", ast: new Parser(tokenize(p.value)).parseExpressionOnly() }
      );
      return { type: "Template", parts, line: t.line };
    }
    if (t.type === "kw") {
      if (t.value === "true") { this.next(); return { type: "Literal", value: true, line: t.line }; }
      if (t.value === "false") { this.next(); return { type: "Literal", value: false, line: t.line }; }
      if (t.value === "null") { this.next(); return { type: "Literal", value: null, line: t.line }; }
      if (t.value === "undefined") { this.next(); return { type: "Literal", value: undefined, line: t.line }; }
      if (t.value === "this") { this.next(); return { type: "Ident", name: "this", line: t.line }; }
      if (t.value === "super") { this.next(); return { type: "Super", line: t.line }; }
      if (t.value === "class") {
        return this.parseClass(true);
      }
      if (t.value === "function") {
        this.next();
        const isGenerator = !!this.match("op", "*");
        const name = this.peek().type === "ident" ? this.next().value : "";
        const params = this.parseParamList();
        const body = this.parseBlock();
        return { type: "FuncExpr", name, params, body, isGenerator, line: t.line };
      }
    }
    if (t.type === "ident") {
      this.next();
      return { type: "Ident", name: t.value, line: t.line };
    }
    if (t.type === "op" && t.value === "(") {
      this.next();
      const expr = this.parseExpression();
      this.expect("op", ")");
      return expr;
    }
    if (t.type === "op" && t.value === "[") {
      this.next();
      const elements = [];
      while (!(this.peek().type === "op" && this.peek().value === "]")) {
        if (this.match("op", "...")) {
          elements.push({ type: "Spread", arg: this.parseAssignment() });
        } else {
          elements.push(this.parseAssignment());
        }
        if (!this.match("op", ",")) break;
      }
      this.expect("op", "]");
      return { type: "ArrayLit", elements, line: t.line };
    }
    if (t.type === "op" && t.value === "{") {
      this.next();
      const props = [];
      while (!(this.peek().type === "op" && this.peek().value === "}")) {
        const line = this.peek().line;
        if (this.match("op", "...")) {
          props.push({ spread: true, arg: this.parseAssignment() });
        } else if (this.match("op", "[")) {
          const keyExpr = this.parseAssignment();
          this.expect("op", "]");
          if (this.peek().type === "op" && this.peek().value === "(") {
            // computed method shorthand: { [k]() {} }
            const m = this.parseObjectMethodRest(null, true, keyExpr, line);
            props.push({ method: true, isGenerator: false, ...m });
          } else {
            this.expect("op", ":");
            const value = this.parseAssignment();
            props.push({ computed: true, keyExpr, value });
          }
        } else {
          const keyTok = this.next();
          const key = String(keyTok.value);
          // accessor: get foo() {} / set foo(v) {}
          if (
            (key === "get" || key === "set") && keyTok.type === "ident" &&
            this.startsMemberKey(this.peek()) &&
            !(this.peek().type === "op" && this.peek().value === ":")
          ) {
            const kind = key;
            let mkey, mcomputed = false, mkeyExpr = null;
            if (this.match("op", "[")) {
              mcomputed = true;
              mkeyExpr = this.parseAssignment();
              this.expect("op", "]");
            } else {
              mkey = String(this.next().value);
            }
            const params = this.parseParamList();
            const body = this.parseBlock();
            props.push({ method: true, kind, computed: mcomputed, keyExpr: mkeyExpr, key: mkey, params, body, line });
            if (!this.match("op", ",")) break;
            continue;
          }
          if (this.peek().type === "op" && this.peek().value === "(") {
            // method shorthand: foo() {}
            const isGenerator = false;
            const params = this.parseParamList();
            const body = this.parseBlock();
            props.push({ method: true, kind: "method", computed: false, keyExpr: null, key, params, body, line, isGenerator });
          } else if (this.match("op", ":")) {
            const value = this.parseAssignment();
            props.push({ computed: false, key, value });
          } else {
            props.push({ computed: false, key, value: { type: "Ident", name: key, line: keyTok.line } });
          }
        }
        if (!this.match("op", ",")) break;
      }
      this.expect("op", "}");
      return { type: "ObjectLit", props, line: t.line };
    }

    throw new SyntaxError(`Unexpected token '${t.value || t.type}' on line ${t.line}`);
  }
}

// ============================================================================
// "Simple" expression annotation: expressions that cannot pause and can be
// evaluated synchronously (no Call / New / Yield / Super / destructuring
// assignment anywhere in the subtree).
// ============================================================================

function exprIsSimple(node) {
  switch (node.type) {
    case "Literal":
    case "Ident":
      return true;
    case "Template":
      return node.parts.every((p) => p.kind === "str" || exprIsSimple(p.ast));
    case "ArrayLit":
      return node.elements.every((el) => el.type !== "Spread" && exprIsSimple(el));
    case "ObjectLit":
      return node.props.every((p) => {
        if (p.spread) return false;
        if (p.method) return false; // evaluated on the slow path (creates user fns)
        if (p.computed && !exprIsSimple(p.keyExpr)) return false;
        return exprIsSimple(p.value);
      });
    case "FuncExpr":
    case "ArrowFunc":
      return true; // creating a closure is synchronous
    case "Unary":
      return exprIsSimple(node.arg);
    case "Update":
      // Ident updates are safe; member updates go through the slow path so
      // accessors and side effects are handled once.
      return node.arg.type === "Ident";
    case "Binary":
      return exprIsSimple(node.left) && exprIsSimple(node.right);
    case "Logical":
      return exprIsSimple(node.left) && exprIsSimple(node.right);
    case "Conditional":
      return exprIsSimple(node.test) && exprIsSimple(node.consequent) && exprIsSimple(node.alternate);
    case "Member":
      if (node.private || node.object.type === "Super") return false;
      if (!exprIsSimple(node.object)) return false;
      if (node.computed && !exprIsSimple(node.prop)) return false;
      return true;
    case "Call":
    case "New":
    case "Yield":
      return false;
    case "Assign":
      if (node.left.type === "Member" && node.left.private) return false;
      if (!(node.left.type === "Ident" || node.left.type === "Member")) return false;
      return exprIsSimple(node.right);
    case "Sequence":
      return node.exprs.every(exprIsSimple);
    default:
      return false;
  }
}

function annotatePattern(pattern) {
  if (!pattern || typeof pattern !== "object") return;
  if (pattern.type === "DefaultPattern") {
    if (pattern.defaultValue) annotateSimple(pattern.defaultValue);
    annotatePattern(pattern.target);
  } else if (pattern.type === "ArrayPattern") {
    pattern.elements.forEach((el) => el && annotatePattern(el));
  } else if (pattern.type === "ObjectPattern") {
    pattern.props.forEach((p) => {
      if (p.defaultValue) annotateSimple(p.defaultValue);
      annotatePattern(p.target);
    });
  }
}

function annotateSimple(node) {
  if (!node || typeof node !== "object") return;
  switch (node.type) {
    case "Program":
    case "Block":
      node.body.forEach(annotateSimple);
      break;
    case "VarDecl":
      node.decls.forEach((d) => d.init && annotateSimple(d.init));
      break;
    case "ExprStmt":
      annotateSimple(node.expr);
      break;
    case "Return":
      if (node.value) annotateSimple(node.value);
      break;
    case "If":
      annotateSimple(node.test);
      if (node.consequent) annotateSimple(node.consequent);
      if (node.alternate) annotateSimple(node.alternate);
      break;
    case "While":
      annotateSimple(node.test);
      annotateSimple(node.body);
      break;
    case "DoWhile":
      annotateSimple(node.body);
      annotateSimple(node.test);
      break;
    case "For":
      if (node.init) annotateSimple(node.init);
      if (node.test) annotateSimple(node.test);
      if (node.update) annotateSimple(node.update);
      annotateSimple(node.body);
      break;
    case "ForOf":
      annotateSimple(node.iterable);
      annotateSimple(node.body);
      break;
    case "ForIn":
      annotateSimple(node.object);
      annotateSimple(node.body);
      break;
    case "Throw":
      annotateSimple(node.arg);
      break;
    case "Labeled":
      annotateSimple(node.body);
      break;
    case "ClassDecl":
    case "ClassExpr":
      if (node.superClass) annotateSimple(node.superClass);
      node.members.forEach((m) => {
        if (m.keyExpr) annotateSimple(m.keyExpr);
        if (m.init) annotateSimple(m.init);
        if (m.params) m.params.forEach((p) => {
          if (p.defaultVal) annotateSimple(p.defaultVal);
          if (p.pattern) annotatePattern(p.pattern);
        });
        if (m.body && m.body.type === "Block") m.body.body.forEach(annotateSimple);
        if (m.block) m.block.body.forEach(annotateSimple);
      });
      break;
    case "ObjectLit":
      node.props.forEach((p) => {
        if (p.method) {
          if (p.keyExpr) annotateSimple(p.keyExpr);
          if (p.params) p.params.forEach((pa) => {
            if (pa.defaultVal) annotateSimple(pa.defaultVal);
            if (pa.pattern) annotatePattern(pa.pattern);
          });
          if (p.body && p.body.type === "Block") p.body.body.forEach(annotateSimple);
        } else {
          if (p.computed && p.keyExpr) annotateSimple(p.keyExpr);
          if (p.value) annotateSimple(p.value);
          if (p.arg) annotateSimple(p.arg);
        }
      });
      break;
    case "Try":
      annotateSimple(node.block);
      if (node.catchBlock) annotateSimple(node.catchBlock);
      if (node.finallyBlock) annotateSimple(node.finallyBlock);
      break;
    case "Switch":
      annotateSimple(node.discriminant);
      node.cases.forEach((c) => {
        if (c.test) annotateSimple(c.test);
        c.body.forEach(annotateSimple);
      });
      break;
    case "FuncDecl":
    case "FuncExpr":
    case "ArrowFunc":
      node.params.forEach((p) => {
        if (p.defaultVal) annotateSimple(p.defaultVal);
        if (p.pattern) annotatePattern(p.pattern);
      });
      if (node.body && node.body.type === "Block") node.body.body.forEach(annotateSimple);
      else if (node.body) annotateSimple(node.body);
      break;
  }
  // Expression nodes get a .simple flag; statements do not need one.
  if (
    ["Literal", "Ident", "Template", "ArrayLit", "ObjectLit", "FuncExpr", "ArrowFunc",
      "Unary", "Update", "Binary", "Logical", "Conditional", "Member", "Call", "New",
      "Yield", "Assign", "Sequence", "Super", "ClassExpr"].includes(node.type)
  ) {
    node.simple = node.type === "Super" ? false : exprIsSimple(node);
  }
}

// ============================================================================
// Lexical Scope & Value Summarization (matches dbg_daemon.py format)
// ============================================================================

class Env {
  constructor(parent = null) {
    this.parent = parent;
    this.vars = new Map();
  }

  define(name, value) {
    this.vars.set(name, value);
  }

  get(name) {
    if (this.vars.has(name)) return this.vars.get(name);
    if (this.parent) return this.parent.get(name);
    throw new ReferenceError(`${name} is not defined`);
  }

  has(name) {
    if (this.vars.has(name)) return true;
    return this.parent ? this.parent.has(name) : false;
  }

  set(name, value) {
    if (this.vars.has(name)) {
      this.vars.set(name, value);
      return;
    }
    if (this.parent && this.parent.has(name)) {
      this.parent.set(name, value);
      return;
    }
    this.vars.set(name, value);
  }

  collectLocals(stopEnv) {
    const out = {};
    const chain = [];
    let cur = this;
    while (cur && cur !== stopEnv) {
      chain.push(cur);
      cur = cur.parent;
    }
    // Outer-to-inner so inner bindings shadow outer ones.
    for (let i = chain.length - 1; i >= 0; i--) {
      for (const [k, v] of chain[i].vars.entries()) {
        if (k === "this" || typeof k === "symbol") continue;
        out[k] = v;
      }
    }
    return out;
  }
}

export function serializeTreeSummary(node, maxNodes = 64) {
  const out = [];
  const q = [node];
  const seen = new Set();
  let head = 0;
  let count = 0;
  while (head < q.length && count < maxNodes) {
    const cur = q[head++];
    if (cur == null) {
      out.push(null);
    } else {
      if (seen.has(cur)) {
        out.push("<cycle>");
        continue;
      }
      seen.add(cur);
      out.push(cur.val);
      count++;
      q.push(cur.left ?? null);
      q.push(cur.right ?? null);
    }
  }
  while (out.length > 0 && out[out.length - 1] === null) {
    out.pop();
  }
  return out;
}

export function serializeListSummary(node, maxNodes = 64) {
  const out = [];
  const seen = new Set();
  let cur = node;
  while (cur != null && out.length < maxNodes) {
    if (seen.has(cur)) {
      out.push("<cycle>");
      break;
    }
    seen.add(cur);
    out.push(cur.val);
    cur = cur.next ?? null;
  }
  if (cur != null && out.length >= maxNodes) {
    out.push("...");
  }
  return out;
}

export function summarizeDVal(val, depth = 0, maxDepth = 3, maxItems = 32, seen = new Set(), allocRef = null, start = 0) {
  if (val === null) return { k: "null" };
  if (val === undefined) return { k: "null", t: "undefined" };
  if (typeof val === "boolean") return { k: "bool", v: val };
  if (typeof val === "number") {
    if (Number.isNaN(val)) return { k: "float", v: "NaN" };
    if (val === Infinity) return { k: "float", v: "Inf" };
    if (val === -Infinity) return { k: "float", v: "-Inf" };
    if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) return { k: "int", v: String(val) };
    return { k: "float", v: val };
  }
  if (typeof val === "bigint") return { k: "int", v: val.toString(), t: "bigint" };
  if (typeof val === "string") {
    return val.length > 256 ? { k: "str", v: val.slice(0, 256), len: val.length, trunc: true } : { k: "str", v: val };
  }
  if (typeof val === "function") return { k: "fn", name: val.__lcName || val.name || "anonymous" };
  if (typeof val === "symbol") return { k: "raw", t: "symbol", text: val.toString() };

  if (val instanceof TreeNode) {
    const nodes = serializeTreeSummary(val).map((n) =>
      n === null ? null : n === "<cycle>" ? { k: "raw", text: "<cycle>" } : summarizeDVal(n, depth + 1, maxDepth, maxItems, seen, allocRef)
    );
    return { k: "tree", val: summarizeDVal(val.val, depth + 1, maxDepth, maxItems, seen, allocRef), nodes };
  }
  if (val instanceof ListNode) {
    const out = [];
    const vis = new Map();
    let cur = val;
    let cycleTo;
    while (cur && out.length < 64) {
      if (vis.has(cur)) {
        cycleTo = vis.get(cur);
        break;
      }
      vis.set(cur, out.length);
      out.push(summarizeDVal(cur.val, depth + 1, maxDepth, maxItems, seen, allocRef));
      cur = cur.next ?? null;
    }
    const res = { k: "list", val: summarizeDVal(val.val, depth + 1, maxDepth, maxItems, seen, allocRef), nodes: out };
    if (cycleTo !== undefined) res.cycleTo = cycleTo;
    return res;
  }

  if (seen.has(val)) return { k: "raw", text: "<cycle>" };

  const withRef = (obj, truncated) => {
    if (truncated && allocRef) obj.ref = allocRef(val);
    return obj;
  };

  if (ArrayBuffer.isView(val)) {
    const end = Math.min(val.length, start + maxItems);
    const items = [];
    if (depth < maxDepth) {
      for (let i = start; i < end; i++) items.push(summarizeDVal(Number(val[i]), depth + 1, maxDepth, maxItems, seen, allocRef));
    }
    return withRef({ k: "seq", t: val.constructor?.name || "TypedArray", len: val.length, items }, depth >= maxDepth || end < val.length);
  }
  if (Array.isArray(val)) {
    if (depth >= maxDepth) return withRef({ k: "seq", len: val.length, items: [] }, val.length > 0);
    seen.add(val);
    try {
      const end = Math.min(val.length, start + maxItems);
      const items = val.slice(start, end).map((x) => summarizeDVal(x, depth + 1, maxDepth, maxItems, seen, allocRef));
      return withRef({ k: "seq", len: val.length, items }, end < val.length);
    } finally {
      seen.delete(val);
    }
  }
  if (val instanceof Map) {
    if (depth >= maxDepth) return withRef({ k: "map", t: "Map", len: val.size, entries: [] }, val.size > 0);
    seen.add(val);
    try {
      const entries = [];
      let i = 0;
      const end = start + maxItems;
      for (const [mk, mv] of val.entries()) {
        if (i >= end) break;
        if (i >= start) {
          entries.push([summarizeDVal(mk, depth + 1, maxDepth, maxItems, seen, allocRef), summarizeDVal(mv, depth + 1, maxDepth, maxItems, seen, allocRef)]);
        }
        i++;
      }
      return withRef({ k: "map", t: "Map", len: val.size, entries }, end < val.size);
    } finally {
      seen.delete(val);
    }
  }
  if (val instanceof Set) {
    if (depth >= maxDepth) return withRef({ k: "set", t: "Set", len: val.size, items: [] }, val.size > 0);
    seen.add(val);
    try {
      const items = [];
      let i = 0;
      const end = start + maxItems;
      for (const sv of val.values()) {
        if (i >= end) break;
        if (i >= start) items.push(summarizeDVal(sv, depth + 1, maxDepth, maxItems, seen, allocRef));
        i++;
      }
      return withRef({ k: "set", t: "Set", len: val.size, items }, end < val.size);
    } finally {
      seen.delete(val);
    }
  }
  if (typeof val === "object") {
    const ctor = val.constructor && val.constructor.name ? val.constructor.name : "Object";
    const keys = Object.keys(val);
    if (depth >= maxDepth) return withRef({ k: "struct", t: ctor, fields: [] }, keys.length > 0);
    seen.add(val);
    try {
      const end = Math.min(keys.length, start + maxItems);
      const fields = [];
      for (let i = start; i < end; i++) {
        fields.push([keys[i], summarizeDVal(val[keys[i]], depth + 1, maxDepth, maxItems, seen, allocRef)]);
      }
      return withRef({ k: "struct", t: ctor, fields }, end < keys.length);
    } finally {
      seen.delete(val);
    }
  }
  return { k: "raw", text: String(val) };
}

export function summarizeValue(val, depth = 0, maxDepth = 3, maxItems = 32, seen = new Set()) {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean" || typeof val === "number") return val;
  if (typeof val === "string") return val.length > 256 ? val.slice(0, 256) + "..." : val;
  if (typeof val === "function") return `<fn ${val.__lcName || val.name || "anonymous"}>`;

  if (val instanceof TreeNode) {
    return {
      $type: "TreeNode",
      val: val.val,
      tree: serializeTreeSummary(val),
    };
  }
  if (val instanceof ListNode) {
    return {
      $type: "ListNode",
      val: val.val,
      list: serializeListSummary(val),
    };
  }

  if (depth >= maxDepth) {
    return Array.isArray(val) ? `[Array(${val.length})]` : String(val);
  }
  if (seen.has(val)) return "<cycle>";

  if (Array.isArray(val)) {
    seen.add(val);
    try {
      const items = val.slice(0, maxItems).map((x) => summarizeValue(x, depth + 1, maxDepth, maxItems, seen));
      if (val.length > maxItems) items.push(`... (${val.length - maxItems} more)`);
      return items;
    } finally {
      seen.delete(val);
    }
  }

  if (val instanceof Map) {
    seen.add(val);
    try {
      const obj = {};
      let i = 0;
      for (const [k, v] of val.entries()) {
        if (i++ >= maxItems) {
          obj["..."] = `(${val.size - maxItems} more)`;
          break;
        }
        obj[String(k)] = summarizeValue(v, depth + 1, maxDepth, maxItems, seen);
      }
      return obj;
    } finally {
      seen.delete(val);
    }
  }

  if (val instanceof Set) {
    seen.add(val);
    try {
      const arr = [];
      let i = 0;
      for (const v of val.values()) {
        if (i++ >= maxItems) {
          arr.push(`... (${val.size - maxItems} more)`);
          break;
        }
        arr.push(summarizeValue(v, depth + 1, maxDepth, maxItems, seen));
      }
      return arr;
    } finally {
      seen.delete(val);
    }
  }

  if (typeof val === "object") {
    seen.add(val);
    try {
      const obj = {};
      const keys = Object.keys(val);
      for (let i = 0; i < Math.min(keys.length, maxItems); i++) {
        obj[keys[i]] = summarizeValue(val[keys[i]], depth + 1, maxDepth, maxItems, seen);
      }
      if (keys.length > maxItems) obj["..."] = `(${keys.length - maxItems} more)`;
      return obj;
    } finally {
      seen.delete(val);
    }
  }

  return String(val);
}

// ============================================================================
// LeetCode TestCase Deserialization / Return Serialization
// ============================================================================

export function buildTreeFromArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0 || arr[0] == null) return null;
  const root = new TreeNode(arr[0]);
  const q = [root];
  let idx = 1;
  while (q.length > 0 && idx < arr.length) {
    const node = q.shift();
    if (idx < arr.length) {
      const leftVal = arr[idx++];
      if (leftVal != null) {
        node.left = new TreeNode(leftVal);
        q.push(node.left);
      }
    }
    if (idx < arr.length) {
      const rightVal = arr[idx++];
      if (rightVal != null) {
        node.right = new TreeNode(rightVal);
        q.push(node.right);
      }
    }
  }
  return root;
}

export function buildListFromArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const dummy = new ListNode(0);
  let cur = dummy;
  for (const v of arr) {
    cur.next = new ListNode(v);
    cur = cur.next;
  }
  return dummy.next;
}

// ============================================================================
// Async Stepping Interpreter
// ============================================================================

export class JsSteppingSession {
  constructor({ code, metaData, testCase, plan = null, breakpoints = [], onEvent, maxSteps }) {
    this.code = code;
    this.metaData = metaData || {};
    this.plan = plan;
    this.testCase = testCase || "";
    this.breakpoints = new Set(breakpoints.map(Number));
    this.onEvent = onEvent;

    this.mode = "continue"; // 'continue' | 'stepOver' | 'stepInto' | 'stepOut' | 'silent'
    this.targetDepth = 0;
    this.depth = 0;
    this.callStack = ["<module>"];
    this.aborted = false;
    this.stepCount = 0;
    this.maxSteps = typeof maxSteps === "number" ? maxSteps : 50_000_000;
    this.lastYieldAt = Date.now();
    this.stdoutBuf = "";

    this.pausedEnv = null;
    this.refTable = null;
    this.resumeResolver = null;
    this.runtime = createLcRuntime({ TreeNode, ListNode, encodeAny: (v) => summarizeValue(v) });
    this.globalEnv = this.#createGlobalEnv();
  }

  #createGlobalEnv() {
    const env = new Env(null);
    const writeStdout = (...args) => {
      const line = args
        .map((a) => {
          if (typeof a === "string") return a;
          try {
            return JSON.stringify(summarizeValue(a));
          } catch {
            return String(a);
          }
        })
        .join(" ");
      this.stdoutBuf += line + "\n";
    };
    const builtins = {
      TreeNode,
      ListNode,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Math,
      Array,
      Object,
      Number,
      String,
      Boolean,
      JSON,
      Reflect,
      Symbol,
      Proxy,
      Promise,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      Infinity,
      NaN,
      undefined,
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      RegExp,
      Date,
      BigInt,
      console: { log: writeStdout, warn: writeStdout, error: writeStdout },
    };
    for (const [k, v] of Object.entries(builtins)) {
      env.define(k, v);
    }
    return env;
  }

  #flushStdout() {
    const s = this.stdoutBuf;
    this.stdoutBuf = "";
    return s;
  }

  async run() {
    let returnValue = null;
    let error = null;
    try {
      // Normalize metaData + test case first so unsupported problems fail
      // before any user code runs.
      const plan = this.plan || buildCallPlan(this.metaData, this.testCase);
      const NodeCls = plan.nodeShape ? this.runtime.nodeClass(plan.nodeShape) : null;
      if (NodeCls) {
        this.globalEnv.define("_Node", NodeCls);
        this.globalEnv.define("Node", NodeCls);
      }

      const tokens = tokenize(this.code);
      const ast = new Parser(tokens).parseProgram();
      annotateSimple(ast);

      // Execute top-level declarations without stepping (defining solution function).
      const prevMode = this.mode;
      this.mode = "silent";
      await this.#execBlockBody(ast.body, this.globalEnv, true);
      this.mode = prevMode;

      returnValue = await this.runtime.runPlan(plan, {
        callEntry: (name, args) => this.#callEntry(name, args),
        construct: (clsName, args) => this.#constructDesign(clsName, args),
        callMethod: (inst, name, args) => this.#callMethod(plan.className, inst, name, args),
      });
    } catch (err) {
      if (err?.isAbort) {
        error = "Stopped by user";
      } else if (err instanceof ThrowSignal) {
        error = this.#throwValueMessage(err.value);
      } else {
        error = err?.message || String(err);
        if (typeof process !== "undefined" && process?.env?.LC_DBG_STACK) {
          console.error("[stack]", err?.stack || String(err));
        }
      }
    }

    this.onEvent({
      event: "exited",
      returnValue,
      stdout: this.#flushStdout(),
      error,
    });
  }

  #throwValueMessage(value) {
    if (value instanceof Error) return value.message;
    try {
      const s = JSON.stringify(summarizeValue(value));
      return `Uncaught ${s}`;
    } catch {
      return `Uncaught ${String(value)}`;
    }
  }

  // Plan hooks -------------------------------------------------------------

  #findFirstUserCallable() {
    for (const [k, v] of this.globalEnv.vars.entries()) {
      if (isUserCallable(v) || (v && v.__lcClass)) return [k, v];
    }
    return [null, null];
  }

  async #callEntry(name, args) {
    let fnName = name;
    let targetFn = fnName && this.globalEnv.has(fnName) ? this.globalEnv.get(fnName) : null;
    if (typeof targetFn !== "function" && !(targetFn && targetFn.__lcClass)) {
      // Fallback: first user-defined function in globalEnv.
      [fnName, targetFn] = this.#findFirstUserCallable();
    }
    if (targetFn && targetFn.__lcClass) {
      // Entry "function" is a class: construct it (design-style single run).
      return await this.#construct(targetFn, args);
    }
    if (typeof targetFn === "function") {
      return await this.#invokeUserFn(targetFn, args, undefined);
    }
    throw new Error(name ? `Function '${name}' not found in code.` : "No user function found to execute.");
  }

  async #constructDesign(clsName, args) {
    let cls = this.globalEnv.has(clsName) ? this.globalEnv.get(clsName) : null;
    if (!cls) {
      // Fallback: first user-defined class in globalEnv.
      for (const v of this.globalEnv.vars.values()) {
        if (v && (v.__lcClass || (v.__lcUserFn && v.prototype))) { cls = v; break; }
      }
    }
    if (!cls) throw new Error(`Class '${clsName}' not found in code.`);
    return await this.#construct(cls, args);
  }

  async #callMethod(clsName, instance, name, args) {
    const fn = instance?.[name];
    if (typeof fn !== "function") {
      throw new Error(`Method '${name}' not found on ${clsName}.`);
    }
    if (isUserCallable(fn)) return await this.#invokeUserFn(fn, args, instance);
    return fn.apply(instance, args);
  }

  sendCommand(cmdObj) {
    const cmd = cmdObj?.cmd;
    if (cmd === "setBreakpoints") {
      const bps = Array.isArray(cmdObj.breakpoints) ? cmdObj.breakpoints : [];
      this.breakpoints = new Set(bps.map(Number));
      return;
    }
    if (cmd === "quit") {
      this.aborted = true;
      if (this.resumeResolver) {
        const res = this.resumeResolver;
        this.resumeResolver = null;
        res();
      }
      return;
    }

    if (cmd === "eval") {
      this.#handleEval(cmdObj.expr || "");
      return;
    }

    if (cmd === "expand") {
      this.#handleExpand(cmdObj);
      return;
    }

    if (!this.resumeResolver) return;

    if (cmd === "continue") {
      this.mode = "continue";
    } else if (cmd === "stepOver") {
      this.mode = "stepOver";
      this.targetDepth = this.depth;
    } else if (cmd === "stepInto") {
      this.mode = "stepInto";
    } else if (cmd === "stepOut") {
      this.mode = "stepOut";
      this.targetDepth = Math.max(0, this.depth - 1);
    }

    const res = this.resumeResolver;
    this.resumeResolver = null;
    res();
  }

  async #handleEval(exprStr) {
    if (!this.pausedEnv) {
      this.onEvent({ event: "evalResult", result: null, error: "Not paused at a frame." });
      return;
    }
    const prevMode = this.mode;
    this.mode = "silent";
    try {
      const exprAst = new Parser(tokenize(exprStr)).parseExpressionOnly();
      annotateSimple(exprAst);
      const val = await this.#evalExpr(exprAst, this.pausedEnv);
      this.onEvent({ event: "evalResult", result: summarizeDVal(val, 0, 3, 32, new Set(), this.#allocRef) });
    } catch (err) {
      const msg = err instanceof ThrowSignal ? this.#throwValueMessage(err.value) : err?.message || String(err);
      this.onEvent({ event: "evalResult", result: null, error: msg });
    } finally {
      this.mode = prevMode;
    }
  }

  #allocRef = (v) => {
    if (!this.refTable) this.refTable = [null];
    this.refTable.push(v);
    return this.refTable.length - 1;
  };

  #handleExpand(cmdObj) {
    const reqId = cmdObj.reqId;
    const ref = Number(cmdObj.ref);
    const start = Math.max(0, Number(cmdObj.start) || 0);
    const count = Math.min(128, Math.max(1, Number(cmdObj.count) || 32));
    if (!this.pausedEnv || !this.refTable || !Number.isInteger(ref) || ref <= 0 || ref >= this.refTable.length) {
      this.onEvent({ event: "expandResult", reqId, ref, value: null, error: "Invalid or expired ref." });
      return;
    }
    const target = this.refTable[ref];
    const value = summarizeDVal(target, 0, 2, count, new Set(), this.#allocRef, start);
    this.onEvent({ event: "expandResult", reqId, ref, value });
  }

  async #maybePause(line, env) {
    if (this.aborted) throw new AbortDebugError();
    if (++this.stepCount > this.maxSteps) {
      throw new Error(`Execution exceeded ${this.maxSteps} steps (possible infinite loop).`);
    }
    if (this.mode === "silent") return;

    // Periodically suspend on a macrotask so UI commands (quit, breakpoints,
    // continue) can be delivered while long loops run. The timer read is
    // amortized over 64 steps.
    if ((this.stepCount & 63) === 0) {
      const now = Date.now();
      if (now - this.lastYieldAt >= 30) {
        this.lastYieldAt = now;
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (this.aborted) throw new AbortDebugError();
      }
    }

    const hitBp = this.breakpoints.has(line);
    const shouldStop =
      hitBp ||
      this.mode === "stepInto" ||
      (this.mode === "stepOver" && this.depth <= this.targetDepth) ||
      (this.mode === "stepOut" && this.depth <= this.targetDepth);

    if (!shouldStop) return;

    this.pausedEnv = env;
    this.refTable = [null];
    const rawLocals = env.collectLocals(this.globalEnv);
    const locals = {};
    for (const [k, v] of Object.entries(rawLocals)) {
      locals[k] = summarizeDVal(v, 0, 3, 32, new Set(), this.#allocRef);
    }

    this.onEvent({
      event: "stopped",
      line,
      function: this.callStack[this.callStack.length - 1] || "<anonymous>",
      locals,
      stdout: this.#flushStdout(),
    });

    await new Promise((resolve) => {
      this.resumeResolver = resolve;
    });
    this.pausedEnv = null;
    this.refTable = null;
    if (this.aborted) throw new AbortDebugError();
  }

  async #execBlockBody(stmts, env, hoistFuncs = false) {
    if (hoistFuncs) {
      for (const s of stmts) {
        if (s.type === "FuncDecl") {
          env.define(
            s.name,
            s.isGenerator
              ? this.#makeUserGenFn(s.name, s.params, s.body, env)
              : this.#makeUserFn(s.name, s.params, s.body, env, { isArrow: false })
          );
        }
      }
    }
    for (const s of stmts) {
      if (s.type === "FuncDecl" && hoistFuncs) continue;
      const sig = await this.#execStmt(s, env);
      if (sig) return sig;
    }
    return null;
  }

  #makeUserFn(name, params, body, closureEnv, opts = {}) {
    const fn = function () {
      // Synchronous invocation is not possible in an async interpreter; user
      // functions are always invoked through #invokeUserFn / #construct.
      throw new Error(
        `Async debug callback '${name || "anonymous"}' cannot be invoked synchronously from native code in BrowserJS mode.`
      );
    };
    fn.__lcUserFn = true;
    fn.__lcName = name || "anonymous";
    fn.__lcParams = params;
    fn.__lcBody = body;
    fn.__lcEnv = closureEnv;
    fn.__lcIsArrow = !!opts.isArrow;
    fn.__lcHomeProto = opts.homeProto || null;
    if (opts.prototypeObj) {
      fn.prototype = opts.prototypeObj;
    } else if (!fn.__lcIsArrow) {
      // Function constructors need a real .prototype so `new` and
      // `Ctor.prototype.method = ...` work like real JS.
      const proto = { constructor: fn };
      fn.prototype = proto;
    }
    return fn;
  }

  #makeUserGenFn(name, params, body, closureEnv) {
    const genFn = (...args) => {
      // Creating a generator object does not run any body code.
      const genObj = {};
      genObj.__lcGenObj = {
        genFn,
        closureEnv,
        args,
        started: false,
        finished: false,
        done: false,
        pendingNext: null,
        waitResume: null,
        sentValue: undefined,
        throwRequested: false,
        returnRequested: false,
        pendingValue: undefined,
      };
      return genObj;
    };
    genFn.__lcUserGen = true;
    genFn.__lcName = name || "anonymous";
    genFn.__lcParams = params;
    genFn.__lcBody = body;
    genFn.__lcEnv = closureEnv;
    return genFn;
  }

  async #invokeUserFn(fn, args, thisVal) {
    const fnEnv = new Env(fn.__lcEnv);
    fnEnv.define("this", thisVal);
    if (!fn.__lcIsArrow) fnEnv.define("arguments", args);
    if (fn.__lcHomeProto) fnEnv.define(SUPER_HOME, fn.__lcHomeProto);
    await this.#bindParams(fn.__lcParams, args, fnEnv);

    this.depth++;
    this.callStack.push(fn.__lcName || "<anonymous>");
    try {
      if (fn.__lcBody.type === "Block") {
        const sig = await this.#execBlockBody(fn.__lcBody.body, fnEnv, true);
        if (sig instanceof ReturnSignal) return sig.value;
        if (sig instanceof ThrowSignal) throw sig;
        return undefined;
      }
      // Expression-bodied arrow: allow breakpoints on its line (e.g. callbacks
      // passed to map/sort). Only pauses when a breakpoint hits or a stepping
      // mode demands it, so hot paths without breakpoints are unaffected.
      await this.#maybePause(fn.__lcBody.line, fnEnv);
      return await this.#evalExpr(fn.__lcBody, fnEnv);
    } finally {
      this.callStack.pop();
      this.depth--;
    }
  }

  async #bindParams(params, args, env) {
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if (p.rest) {
        await this.#bindPattern(p.pattern, args.slice(i), env, true);
        break;
      }
      let val = args[i];
      if (val === undefined && p.defaultVal) {
        val = await this.#evalExpr(p.defaultVal, env);
      }
      await this.#bindPattern(p.pattern, val, env, true);
    }
  }

  // -----------------------------------------------------------------------
  // Generator driver: user generator bodies are executed as coroutines on
  // top of the async interpreter. A `yield` completes the pending next()
  // and suspends by awaiting a resume promise, so generators can be infinite,
  // call user functions, use breakpoints, etc.
  // -----------------------------------------------------------------------

  async #genRun(g) {
    const fn = g.genFn;
    const genObj = g.genObj;
    const fnEnv = new Env(fn.__lcEnv);
    fnEnv.define("this", g.thisVal);
    if (!fn.__lcIsArrow) fnEnv.define("arguments", g.args);
    if (fn.__lcHomeProto) fnEnv.define(SUPER_HOME, fn.__lcHomeProto);
    fnEnv.define(GEN_STATE, g);
    await this.#bindParams(fn.__lcParams, g.args, fnEnv);

    this.depth++;
    this.callStack.push((fn.__lcName || "<anonymous>") + "*");
    try {
      let sig;
      if (fn.__lcBody.type === "Block") {
        sig = await this.#execBlockBody(fn.__lcBody.body, fnEnv, true);
      } else {
        sig = new ReturnSignal(await this.#evalExpr(fn.__lcBody, fnEnv));
      }
      g.finished = true;
      const result = sig instanceof ReturnSignal ? sig.value : undefined;
      if (g.pendingNext) {
        const pn = g.pendingNext;
        g.pendingNext = null;
        pn.res({ value: result, done: true });
      }
    } catch (err) {
      g.finished = true;
      if (err instanceof ReturnSignal) {
        // `.return(v)` unwinding through a yield: normal completion.
        if (g.pendingNext) {
          const pn = g.pendingNext;
          g.pendingNext = null;
          pn.res({ value: err.value, done: true });
        }
        return;
      }
      const value = err instanceof ThrowSignal ? err.value : err;
      if (g.pendingNext) {
        const pn = g.pendingNext;
        g.pendingNext = null;
        pn.rej(value instanceof Error ? value : new ThrowSignal(value));
      } else {
        g.pendingError = value;
      }
    } finally {
      this.callStack.pop();
      this.depth--;
    }
  }

  async #genNext(genObj, action, arg) {
    const g = genObj.__lcGenObj;
    if (g.pendingError) {
      const e = g.pendingError;
      g.pendingError = undefined;
      throw e instanceof Error ? e : new ThrowSignal(e);
    }
    if (g.finished || g.done) {
      if (action === "return") return { value: arg, done: true };
      return { value: undefined, done: true };
    }
    if (!g.started) {
      if (action === "throw") {
        g.done = true;
        g.finished = true;
        throw arg instanceof Error ? arg : new ThrowSignal(arg);
      }
      g.started = true;
      g.genObj = genObj;
      g.sentValue = arg;
      const result = await new Promise((res, rej) => {
        g.pendingNext = { res, rej };
        this.#genRun(g);
      });
      if (g.finished) g.done = true;
      return result;
    }
    // Resume a suspended generator.
    if (action === "throw") {
      g.throwRequested = true;
      g.pendingValue = arg;
    } else if (action === "return") {
      g.returnRequested = true;
      g.pendingValue = arg;
    } else {
      g.pendingValue = arg;
    }
    const result = await new Promise((res, rej) => {
      g.pendingNext = { res, rej };
      g.waitResume(arg);
    });
    if (g.finished) g.done = true;
    return result;
  }

  // Evaluates a `yield` / `yield*` expression from within a generator body.
  async #evalYield(node, env) {
    const g = env.get(GEN_STATE);
    if (node.delegate) {
      const it = await this.#evalExpr(node.arg, env);
      let result;
      while (true) {
        result = it && it.__lcGenObj
          ? await this.#genNext(it, "next", undefined)
          : await this.#nextOfIterator(it);
        if (result.done) break;
        // yield the delegated value out
        if (g.pendingNext) {
          const pn = g.pendingNext;
          g.pendingNext = null;
          pn.res({ value: result.value, done: false });
        }
        await new Promise((res) => { g.waitResume = res; });
        g.waitResume = null;
        if (g.throwRequested) {
          g.throwRequested = false;
          throw new ThrowSignal(g.pendingValue);
        }
        if (g.returnRequested) {
          g.returnRequested = false;
          throw new ReturnSignal(g.pendingValue); // unwind as an exception
        }
      }
      return result.value;
    }
    const value = node.arg ? await this.#evalExpr(node.arg, env) : undefined;
    // Complete the pending next().
    if (g.pendingNext) {
      const pn = g.pendingNext;
      g.pendingNext = null;
      pn.res({ value, done: false });
    }
    // Suspend until the next next()/return()/throw().
    const sent = await new Promise((res) => { g.waitResume = res; });
    g.waitResume = null;
    if (g.throwRequested) {
      g.throwRequested = false;
      throw new ThrowSignal(g.pendingValue);
    }
    if (g.returnRequested) {
      g.returnRequested = false;
      throw new ReturnSignal(g.pendingValue); // unwind as an exception
    }
    return sent;
  }

  async #nextOfIterator(it) {
    if (it == null) throw new TypeError(`${String(it)} is not iterable`);
    if (typeof it[Symbol.asyncIterator] === "function") {
      return await it[Symbol.asyncIterator]().next();
    }
    const r = it.next();
    return r && typeof r.then === "function" ? await r : r;
  }

  async #bindPattern(pattern, value, env, isDefine) {
    if (pattern.type === "IdentPattern") {
      if (isDefine) env.define(pattern.name, value);
      else env.set(pattern.name, value);
      return;
    }
    if (pattern.type === "DefaultPattern") {
      let v = value;
      if (v === undefined && pattern.defaultValue) {
        v = await this.#evalExpr(pattern.defaultValue, env);
      }
      await this.#bindPattern(pattern.target, v, env, isDefine);
      return;
    }
    if (pattern.type === "ArrayPattern") {
      const arr = Array.isArray(value) ? value : Array.from(value ?? []);
      for (let i = 0; i < pattern.elements.length; i++) {
        const el = pattern.elements[i];
        if (!el) continue;
        if (el.type === "RestPattern") {
          if (isDefine) env.define(el.name, arr.slice(i));
          else env.set(el.name, arr.slice(i));
          break;
        }
        await this.#bindPattern(el, arr[i], env, isDefine);
      }
      return;
    }
    if (pattern.type === "ObjectPattern") {
      const obj = value ?? {};
      for (const prop of pattern.props) {
        if (prop.rest) {
          // { x, ...rest } — rest collects the remaining enumerable own props
          const seenKeys = new Set(
            pattern.props.filter((p) => !p.rest).map((p) => p.key)
          );
          const restObj = {};
          for (const k of Object.keys(obj)) {
            if (!seenKeys.has(k)) restObj[k] = obj[k];
          }
          if (isDefine) env.define(prop.key, restObj);
          else env.set(prop.key, restObj);
          break;
        }
        let v = obj[prop.key];
        if (v === undefined && prop.defaultValue) {
          v = await this.#evalExpr(prop.defaultValue, env);
        }
        await this.#bindPattern(prop.target, v, env, isDefine);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Statements
  // -----------------------------------------------------------------------

  async #execStmt(node, env) {
    if (!node || node.type === "Empty") return null;

    switch (node.type) {
      case "Block": {
        const blockEnv = new Env(env);
        return await this.#execBlockBody(node.body, blockEnv, true);
      }

      case "FuncDecl":
        env.define(node.name, node.isGenerator
          ? this.#makeUserGenFn(node.name, node.params, node.body, env)
          : this.#makeUserFn(node.name, node.params, node.body, env, { isArrow: false }));
        return null;

      case "ClassDecl":
        env.define(node.name, await this.#evalClass(node, env, node.name));
        return null;

      case "Labeled": {
        const sig = await this.#execStmt(node.body, env);
        if (
          sig instanceof BreakSignal && sig.label && node.labels.includes(sig.label)
        ) {
          return null;
        }
        return sig;
      }
    }

    // Pause before executing statement.
    await this.#maybePause(node.line, env);

    switch (node.type) {
      case "Switch": {
        // One lexical scope for the whole switch body (let/const declared in
        // one clause are visible in the clauses after it).
        const switchEnv = new Env(env);
        const discriminant = await this.#evalExpr(node.discriminant, switchEnv);
        const labels = node.labels;
        // Find the matching clause (strict ===); `default` (at most one) is
        // the fallback start when no case matches.
        let startIdx = -1;
        let defaultIdx = -1;
        for (let i = 0; i < node.cases.length; i++) {
          const c = node.cases[i];
          if (c.kind === "default") { defaultIdx = i; continue; }
          const testVal = await this.#evalExpr(c.test, switchEnv);
          if (discriminant === testVal) { startIdx = i; break; }
        }
        if (startIdx === -1 && defaultIdx !== -1) startIdx = defaultIdx;
        if (startIdx === -1) return null; // no match, no default
        // Execute from the matching clause, falling through clause boundaries
        // until a break/return/throw.
        for (let i = startIdx; i < node.cases.length; i++) {
          const clause = node.cases[i];
          let broke = false;
          for (const stmt of clause.body) {
            const sig = await this.#execStmt(stmt, switchEnv);
            if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
            if (sig instanceof BreakSignal) {
              // unlabeled break exits the switch; labeled break must match a
              // label on the switch itself, otherwise keep unwinding
              if (!sig.label || (labels && labels.includes(sig.label))) {
                broke = true;
                break;
              }
              return sig;
            }
            if (sig instanceof ContinueSignal) {
              // continue always targets an enclosing loop
              return sig;
            }
            if (sig) return sig; // safety
          }
          if (broke) break; // leave the switch entirely (no fallthrough past break)
        }
        return null;
      }

      case "VarDecl": {
        // `var` declarations inside a loop body share the function scope;
        // declare them into the current env (legacy behavior preserved).
        for (const d of node.decls) {
          const val = d.init ? await this.#evalExpr(d.init, env) : undefined;
          await this.#bindPattern(d.pattern, val, env, true);
        }
        return null;
      }

      case "ExprStmt":
        await this.#evalExpr(node.expr, env);
        return null;

      case "Return": {
        const val = node.value ? await this.#evalExpr(node.value, env) : undefined;
        return new ReturnSignal(val);
      }

      case "Break":
        return new BreakSignal(node.label);

      case "Continue":
        return new ContinueSignal(node.label);

      case "Throw": {
        const errVal = await this.#evalExpr(node.arg, env);
        return new ThrowSignal(errVal);
      }

      case "If": {
        const cond = await this.#evalExpr(node.test, env);
        if (cond) return await this.#execStmt(node.consequent, env);
        if (node.alternate) return await this.#execStmt(node.alternate, env);
        return null;
      }

      case "While": {
        while (await this.#evalExpr(node.test, env)) {
          const sig = await this.#execStmt(node.body, env);
          if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
          if (sig instanceof BreakSignal) {
            if (!sig.label || (node.labels && node.labels.includes(sig.label))) break;
            return sig;
          }
          if (sig instanceof ContinueSignal) {
            if (sig.label && !(node.labels && node.labels.includes(sig.label))) return sig;
          }
          await this.#maybePause(node.line, env);
        }
        return null;
      }

      case "DoWhile": {
        do {
          const sig = await this.#execStmt(node.body, env);
          if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
          if (sig instanceof BreakSignal) {
            if (!sig.label || (node.labels && node.labels.includes(sig.label))) break;
            return sig;
          }
          if (sig instanceof ContinueSignal) {
            if (sig.label && !(node.labels && node.labels.includes(sig.label))) return sig;
          }
        } while (await this.#evalExpr(node.test, env));
        return null;
      }

      case "For": {
        const loopEnv = new Env(env);
        // Per-iteration bindings for let/const loop variables (spec behavior).
        const perIter = node.init && node.init.type === "VarDecl" && node.init.kind !== "var"
          ? new Env(env)
          : null;
        if (node.init) {
          if (node.init.type === "VarDecl") {
            await this.#execVarDeclInto(node.init, perIter || loopEnv);
          } else {
            await this.#evalExpr(node.init, loopEnv);
          }
        }
        while (true) {
          const iterEnv = perIter ? this.#cloneLoopVars(perIter, new Env(env)) : loopEnv;
          if (node.test && !(await this.#evalExpr(node.test, iterEnv))) break;
          const sig = await this.#execStmt(node.body, iterEnv);
          if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
          if (sig instanceof BreakSignal) {
            if (!sig.label || (node.labels && node.labels.includes(sig.label))) break;
            return sig;
          }
          if (sig instanceof ContinueSignal) {
            // A labeled continue for an enclosing loop must propagate out.
            if (sig.label && !(node.labels && node.labels.includes(sig.label))) return sig;
          }
          // ContinueSignal (labeled or not) falls through to the update.
          // Spec order: the update expression runs in the *next* iteration's
          // environment, so closures created in this iteration keep the
          // pre-update value of the loop binding.
          if (perIter) this.#copyLoopVars(iterEnv, perIter);
          const updEnv = perIter ? this.#cloneLoopVars(perIter, new Env(env)) : iterEnv;
          if (node.update) await this.#evalExpr(node.update, updEnv);
          if (perIter) this.#copyLoopVars(updEnv, perIter);
          await this.#maybePause(node.line, updEnv);
        }
        return null;
      }

      case "ForOf": {
        const iterable = await this.#evalExpr(node.iterable, env);
        const labels = node.labels;
        // Generator objects are consumed lazily so `break` works on infinite
        // generators; everything else is materialized.
        if (iterable && iterable.__lcGenObj) {
          while (true) {
            const r = await this.#genNext(iterable, "next", undefined);
            if (r.done) break;
            const iterEnv = new Env(env);
            await this.#bindPattern(node.pattern, r.value, iterEnv, true);
            const sig = await this.#execStmt(node.body, iterEnv);
            if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
            if (sig instanceof BreakSignal) {
              if (!sig.label || (labels && labels.includes(sig.label))) break;
              return sig;
            }
            if (sig instanceof ContinueSignal) {
              if (sig.label && !(labels && labels.includes(sig.label))) return sig;
            }
            await this.#maybePause(node.line, iterEnv);
          }
          return null;
        }
        const items = await this.#iterateForOf(iterable);
        for (const item of items) {
          const iterEnv = new Env(env);
          await this.#bindPattern(node.pattern, item, iterEnv, true);
          const sig = await this.#execStmt(node.body, iterEnv);
          if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
          if (sig instanceof BreakSignal) {
            if (!sig.label || (labels && labels.includes(sig.label))) break;
            return sig;
          }
          if (sig instanceof ContinueSignal) {
            if (sig.label && !(labels && labels.includes(sig.label))) return sig;
          }
          await this.#maybePause(node.line, iterEnv);
        }
        return null;
      }

      case "ForIn": {
        const obj = await this.#evalExpr(node.object, env);
        const keys = [];
        for (const key in obj) keys.push(key);
        const labels = node.labels;
        for (const key of keys) {
          const iterEnv = new Env(env);
          await this.#bindPattern(node.pattern, key, iterEnv, true);
          const sig = await this.#execStmt(node.body, iterEnv);
          if (sig instanceof ReturnSignal || sig instanceof ThrowSignal) return sig;
          if (sig instanceof BreakSignal) {
            if (!sig.label || (labels && labels.includes(sig.label))) break;
            return sig;
          }
          if (sig instanceof ContinueSignal) {
            if (sig.label && !(labels && labels.includes(sig.label))) return sig;
          }
          await this.#maybePause(node.line, iterEnv);
        }
        return null;
      }

      case "Try": {
        let sig = null;
        let pendingThrow = null;
        try {
          sig = await this.#execStmt(node.block, env);
        } catch (err) {
          if (err?.isAbort) throw err;
          if (err instanceof ReturnSignal || err instanceof BreakSignal || err instanceof ContinueSignal) {
            // control-flow unwinding (e.g. generator .return() through a
            // try/finally) — run finally, then keep unwinding
            if (node.finallyBlock) {
              const fsigC = await this.#execStmt(node.finallyBlock, env);
              if (fsigC) return fsigC;
            }
            throw err;
          }
          pendingThrow = err instanceof ThrowSignal ? err : new ThrowSignal(err);
        }
        // A `throw` statement returns a ThrowSignal as a completion record;
        // route it to the catch block the same way as a thrown exception.
        if (sig instanceof ThrowSignal) {
          pendingThrow = sig;
          sig = null;
        }
        if (pendingThrow && node.catchBlock) {
          const thrown = pendingThrow;
          pendingThrow = null;
          const catchEnv = new Env(env);
          if (node.catchParam) catchEnv.define(node.catchParam, thrown.value);
          sig = await this.#execStmt(node.catchBlock, catchEnv);
          if (sig instanceof ThrowSignal) pendingThrow = sig;
        }
        if (node.finallyBlock) {
          const fsig = await this.#execStmt(node.finallyBlock, env);
          // finally overrides any pending completion (return / break / continue / throw)
          if (fsig) return fsig;
        }
        if (pendingThrow) throw pendingThrow;
        return sig;
      }

      default:
        throw new Error(`Unsupported statement type: ${node.type}`);
    }
  }

  async #execVarDeclInto(node, env) {
    for (const d of node.decls) {
      const val = d.init ? await this.#evalExpr(d.init, env) : undefined;
      await this.#bindPattern(d.pattern, val, env, true);
    }
  }

  #cloneLoopVars(srcEnv, dstEnv) {
    for (const [k, v] of srcEnv.vars.entries()) dstEnv.define(k, v);
    return dstEnv;
  }

  #copyLoopVars(srcEnv, dstEnv) {
    for (const k of dstEnv.vars.keys()) {
      if (srcEnv.vars.has(k)) dstEnv.vars.set(k, srcEnv.vars.get(k));
    }
  }

  // Materialize an iterable into an array (supports generator objects and
  // user code paths that need async consumption).
  async #iterateForOf(iterable) {
    if (iterable == null) throw new TypeError(`${String(iterable)} is not iterable`);
    if (iterable.__lcGenObj) {
      const out = [];
      while (true) {
        const r = await this.#genNext(iterable, "next", undefined);
        if (r.done) break;
        out.push(r.value);
      }
      return out;
    }
    if (typeof iterable === "string") return [...iterable];
    if (Array.isArray(iterable) || iterable instanceof Map || iterable instanceof Set) {
      return [...iterable];
    }
    if (typeof iterable[Symbol.iterator] === "function") return [...iterable];
    throw new TypeError(`${String(iterable)} is not iterable`);
  }

  // -----------------------------------------------------------------------
  // Synchronous fast path for expressions that cannot pause.
  // Throws NotSimpleError to fall back to the async path.
  // -----------------------------------------------------------------------

  #evalFast(node, env) {
    switch (node.type) {
      case "Literal":
        return node.value;
      case "Ident":
        return env.get(node.name);
      case "Template": {
        let out = "";
        for (const p of node.parts) {
          out += p.kind === "str" ? p.value : String(this.#evalFast(p.ast, env));
        }
        return out;
      }
      case "ArrayLit": {
        const arr = [];
        for (const el of node.elements) arr.push(this.#evalFast(el, env));
        return arr;
      }
      case "ObjectLit": {
        const obj = {};
        for (const p of node.props) {
          const key = p.computed ? this.#evalFast(p.keyExpr, env) : p.key;
          obj[key] = this.#evalFast(p.value, env);
        }
        return obj;
      }
      case "FuncExpr":
        if (node.isGenerator) return this.#makeUserGenFn(node.name || "", node.params, node.body, env);
        return this.#makeUserFn(node.name || "", node.params, node.body, env, { isArrow: false });
      case "ArrowFunc":
        return this.#makeUserFn(node.name || "", node.params, node.body, env, { isArrow: true });
      case "Unary": {
        if (node.op === "typeof") {
          if (node.arg.type === "Ident" && !env.has(node.arg.name)) return "undefined";
          return typeof this.#evalFast(node.arg, env);
        }
        if (node.op === "delete" && node.arg.type === "Member") {
          const obj = this.#evalFast(node.arg.object, env);
          const prop = node.arg.computed ? this.#evalFast(node.arg.prop, env) : node.arg.prop;
          return delete obj[prop];
        }
        const v = this.#evalFast(node.arg, env);
        switch (node.op) {
          case "!": return !v;
          case "-": return -v;
          case "+": return +v;
          case "~": return ~v;
          case "void": return undefined;
          default: return v;
        }
      }
      case "Update": {
        if (node.arg.type !== "Ident") throw new NotSimpleError();
        const delta = node.op === "++" ? 1 : -1;
        const oldVal = env.get(node.arg.name);
        const nextVal = oldVal + delta;
        env.set(node.arg.name, nextVal);
        return node.prefix ? nextVal : oldVal;
      }
      case "Binary": {
        const l = this.#evalFast(node.left, env);
        const r = this.#evalFast(node.right, env);
        return this.#applyBinary(node.op, l, r);
      }
      case "Logical": {
        const left = this.#evalFast(node.left, env);
        if (node.op === "&&") return left ? this.#evalFast(node.right, env) : left;
        if (node.op === "||") return left ? left : this.#evalFast(node.right, env);
        return left ?? this.#evalFast(node.right, env); // '??'
      }
      case "Conditional":
        return this.#evalFast(node.test, env)
          ? this.#evalFast(node.consequent, env)
          : this.#evalFast(node.alternate, env);
      case "Member": {
        if (node.private) throw new NotSimpleError();
        const obj = this.#evalFast(node.object, env);
        if (node.optional && (obj === null || obj === undefined)) return undefined;
        if (obj === null || obj === undefined) throw new NotSimpleError(); // let the slow path throw TypeError
        const prop = node.computed ? this.#evalFast(node.prop, env) : node.prop;
        if (typeof obj === "object" && obj.__lcHasAccessor) throw new NotSimpleError();
        return obj[prop];
      }
      case "Assign": {
        if (node.left.type === "Member" && node.left.private) throw new NotSimpleError();
        const rhs = this.#evalFast(node.right, env);
        if (node.left.type === "Ident") {
          if (node.op === "=") {
            env.set(node.left.name, rhs);
            return rhs;
          }
          const cur = env.get(node.left.name);
          const nextVal = this.#applyBinary(node.op.slice(0, -1), cur, rhs);
          env.set(node.left.name, nextVal);
          return nextVal;
        }
        // Member target
        const obj = this.#evalFast(node.left.object, env);
        if (obj === null || obj === undefined) throw new NotSimpleError();
        const prop = node.left.computed ? this.#evalFast(node.left.prop, env) : node.left.prop;
        if (typeof obj === "object" && obj.__lcHasAccessor) throw new NotSimpleError();
        if (node.op === "=") {
          obj[prop] = rhs;
          return rhs;
        }
        const nextVal = this.#applyBinary(node.op.slice(0, -1), obj[prop], rhs);
        obj[prop] = nextVal;
        return nextVal;
      }
      case "Sequence": {
        let res;
        for (const e of node.exprs) res = this.#evalFast(e, env);
        return res;
      }
      default:
        throw new NotSimpleError();
    }
  }

  #applyBinary(op, l, r) {
    switch (op) {
      case "+": return l + r;
      case "-": return l - r;
      case "*": return l * r;
      case "/": return l / r;
      case "%": return l % r;
      case "**": return l ** r;
      case "==": return l == r; // eslint-disable-line eqeqeq
      case "!=": return l != r; // eslint-disable-line eqeqeq
      case "===": return l === r;
      case "!==": return l !== r;
      case "<": return l < r;
      case "<=": return l <= r;
      case ">": return l > r;
      case ">=": return l >= r;
      case "<<": return l << r;
      case ">>": return l >> r;
      case ">>>": return l >>> r;
      case "&": return l & r;
      case "|": return l | r;
      case "^": return l ^ r;
      case "in": return l in r;
      case "instanceof": return this.#instanceOf(l, r);
      default: throw new Error(`Unsupported binary op: ${op}`);
    }
  }

  #instanceOf(l, r) {
    if (r && r.__lcClass) {
      const targetProto = r.__lcClass.protoObj;
      let p = l !== null && (typeof l === "object" || typeof l === "function") ? Object.getPrototypeOf(l) : null;
      while (p) {
        if (p === targetProto) return true;
        p = Object.getPrototypeOf(p);
      }
      return false;
    }
    if (r && r.__lcUserFn) {
      if (l === null || (typeof l !== "object" && typeof l !== "function")) return false;
      let p = Object.getPrototypeOf(l);
      while (p) {
        if (p === r.prototype) return true;
        p = Object.getPrototypeOf(p);
      }
      return false;
    }
    if (typeof r !== "function") throw new TypeError(`Right-hand side of 'instanceof' is not callable`);
    return l instanceof r;
  }

  // -----------------------------------------------------------------------
  // Async (slow) expression evaluation. Every child is evaluated through
  // #evalExpr, which uses the fast path whenever possible.
  // -----------------------------------------------------------------------

  async #evalExpr(node, env) {
    if (node.simple !== false) {
      try {
        return this.#evalFast(node, env);
      } catch (e) {
        if (!(e instanceof NotSimpleError)) throw e;
        // fall through to the async path
      }
    }

    switch (node.type) {
      case "Literal":
        return node.value;

      case "Template": {
        let out = "";
        for (const p of node.parts) {
          if (p.kind === "str") out += p.value;
          else out += String(await this.#evalExpr(p.ast, env));
        }
        return out;
      }

      case "Ident":
        return env.get(node.name);

      case "ArrayLit": {
        const arr = [];
        for (const el of node.elements) {
          if (el.type === "Spread") {
            const spread = await this.#evalSpreadValue(await this.#evalExpr(el.arg, env));
            arr.push(...spread);
          } else {
            arr.push(await this.#evalExpr(el, env));
          }
        }
        return arr;
      }

      case "ObjectLit": {
        const obj = {};
        let hasAccessor = false;
        for (const p of node.props) {
          if (p.spread) {
            Object.assign(obj, await this.#evalExpr(p.arg, env));
          } else if (p.method) {
            const key = p.computed ? await this.#evalExpr(p.keyExpr, env) : p.key;
            if (p.kind === "get" || p.kind === "set") {
              const accessorFn = this.#makeUserFn(key, p.params, p.body, env, {
                isArrow: false, homeProto: obj,
              });
              const desc = Object.getOwnPropertyDescriptor(obj, key) || {
                enumerable: true, configurable: true,
              };
              desc[p.kind === "get" ? "get" : "set"] = accessorFn;
              Object.defineProperty(obj, key, desc);
              hasAccessor = true;
            } else {
              obj[key] = this.#makeUserFn(String(key), p.params, p.body, env, {
                isArrow: false, homeProto: obj,
              });
            }
          } else {
            const key = p.computed ? await this.#evalExpr(p.keyExpr, env) : p.key;
            obj[key] = await this.#evalExpr(p.value, env);
          }
        }
        if (hasAccessor) {
          Object.defineProperty(obj, "__lcHasAccessor", { value: true, enumerable: false, configurable: true });
        }
        return obj;
      }

      case "FuncExpr":
        if (node.isGenerator) return this.#makeUserGenFn(node.name || "", node.params, node.body, env);
        return this.#makeUserFn(node.name || "", node.params, node.body, env, { isArrow: false });

      case "ArrowFunc":
        return this.#makeUserFn(node.name || "", node.params, node.body, env, { isArrow: true });

      case "ClassExpr":
        return await this.#evalClass(node, env, node.name);

      case "Sequence": {
        let res;
        for (const e of node.exprs) res = await this.#evalExpr(e, env);
        return res;
      }

      case "Conditional":
        return (await this.#evalExpr(node.test, env))
          ? await this.#evalExpr(node.consequent, env)
          : await this.#evalExpr(node.alternate, env);

      case "Logical": {
        const left = await this.#evalExpr(node.left, env);
        if (node.op === "&&") return left ? await this.#evalExpr(node.right, env) : left;
        if (node.op === "||") return left ? left : await this.#evalExpr(node.right, env);
        return left ?? (await this.#evalExpr(node.right, env));
      }

      case "Unary": {
        if (node.op === "typeof") {
          if (node.arg.type === "Ident" && !env.has(node.arg.name)) return "undefined";
          return typeof (await this.#evalExpr(node.arg, env));
        }
        if (node.op === "delete" && node.arg.type === "Member") {
          const obj = await this.#evalExpr(node.arg.object, env);
          const prop = node.arg.computed ? await this.#evalExpr(node.arg.prop, env) : node.arg.prop;
          return delete obj[prop];
        }
        const v = await this.#evalExpr(node.arg, env);
        switch (node.op) {
          case "!": return !v;
          case "-": return -v;
          case "+": return +v;
          case "~": return ~v;
          case "void": return undefined;
          default: return v;
        }
      }

      case "Update": {
        const delta = node.op === "++" ? 1 : -1;
        if (node.arg.type === "Ident") {
          const oldVal = env.get(node.arg.name);
          const nextVal = oldVal + delta;
          env.set(node.arg.name, nextVal);
          return node.prefix ? nextVal : oldVal;
        }
        if (node.arg.type === "Member") {
          const obj = await this.#evalExpr(node.arg.object, env);
          const prop = node.arg.computed ? await this.#evalExpr(node.arg.prop, env) : node.arg.prop;
          const oldVal = await this.#readMember(obj, prop, node.arg);
          const nextVal = oldVal + delta;
          await this.#writeMember(obj, prop, nextVal, env, node.arg);
          return node.prefix ? nextVal : oldVal;
        }
        throw new SyntaxError("Invalid update target");
      }

      case "Binary": {
        const l = await this.#evalExpr(node.left, env);
        const r = await this.#evalExpr(node.right, env);
        return this.#applyBinary(node.op, l, r);
      }

      case "Yield":
        return await this.#evalYield(node, env);

      case "Assign": {
        const rhs = await this.#evalExpr(node.right, env);
        if (node.left.type === "ArrayLit" && node.op === "=") {
          // Destructuring assignment e.g. [root.left, root.right] = [right, left]
          const vals = Array.isArray(rhs) ? rhs : Array.from(rhs ?? []);
          for (let i = 0; i < node.left.elements.length; i++) {
            await this.#assignTarget(node.left.elements[i], "=", vals[i], env);
          }
          return rhs;
        }
        if (node.left.type === "ObjectLit") {
          // Object destructuring assignment e.g. ({a, b} = obj)
          for (const p of node.left.props) {
            const v = rhs?.[p.key];
            await this.#assignTarget(p.value, "=", v, env);
          }
          return rhs;
        }
        return await this.#assignTarget(node.left, node.op, rhs, env);
      }

      case "Member": {
        const obj = await this.#evalExpr(node.object, env);
        if (node.optional && obj == null) return undefined;
        const prop = node.computed ? await this.#evalExpr(node.prop, env) : node.prop;
        return await this.#readMember(obj, prop, node);
      }

      case "Super":
        throw new SyntaxError("'super' keyword unexpected here");

      case "New": {
        const ctor = await this.#evalExpr(node.callee, env);
        const args = await this.#evalArgs(node.args, env);
        return await this.#construct(ctor, args);
      }

      case "Call":
        return await this.#evalCall(node, env);

      default:
        throw new Error(`Unsupported expression type: ${node.type}`);
    }
  }

  async #evalSpreadValue(v) {
    if (v && v.__lcGenObj) {
      const out = [];
      while (true) {
        const r = await this.#genNext(v, "next", undefined);
        if (r.done) break;
        out.push(r.value);
      }
      return out;
    }
    if (Array.isArray(v)) return v;
    if (typeof v === "string") return [...v];
    if (v instanceof Map || v instanceof Set) return [...v];
    if (v && typeof v[Symbol.iterator] === "function") return [...v];
    if (v == null) return [];
    throw new TypeError(`${String(v)} is not iterable`);
  }

  async #readMember(obj, prop, node = null) {
    if (obj === null || obj === undefined) {
      throw new TypeError(
        `Cannot read properties of ${obj === null ? "null" : "undefined"} (reading '${String(prop)}')`
      );
    }
    const key = node && node.private ? privSym(String(prop)) : prop;
    if (typeof obj === "object" || typeof obj === "function") {
      if (obj.__lcHasAccessor) {
        // Walk the prototype chain for an accessor.
        let cur = obj;
        while (cur) {
          const desc = Object.getOwnPropertyDescriptor(cur, key);
          if (desc) {
            if (desc.get) {
              if (desc.get.__lcUserFn) return await this.#invokeUserFn(desc.get, [], obj);
              return desc.get.call(obj);
            }
            return desc.value;
          }
          cur = Object.getPrototypeOf(cur);
        }
        return undefined;
      }
      return obj[key];
    }
    return obj[key];
  }

  async #writeMember(obj, prop, value, env, node = null) {
    if (obj === null || obj === undefined) {
      throw new TypeError(
        `Cannot set properties of ${obj === null ? "null" : "undefined"} (setting '${String(prop)}')`
      );
    }
    const key = node && node.private ? privSym(String(prop)) : prop;
    if (typeof obj === "object" || typeof obj === "function") {
      if (obj.__lcHasAccessor) {
        let cur = obj;
        while (cur) {
          const desc = Object.getOwnPropertyDescriptor(cur, key);
          if (desc) {
            if (desc.set) {
              if (desc.set.__lcUserFn) return await this.#invokeUserFn(desc.set, [value], obj);
              return desc.set.call(obj, value);
            }
            if ("value" in desc) break; // plain data property (e.g. shadowing field): normal write
            return value; // getter-only: silently ignored in sloppy mode
          }
          cur = Object.getPrototypeOf(cur);
        }
      }
      obj[key] = value;
      return value;
    }
    // Primitives: writes are silently ignored (JS semantics)
    return value;
  }

  async #evalCall(node, env) {
    let thisVal = undefined;
    let fn;
    let propName = null;
    const cal = node.callee;

    if (cal.type === "Member") {
      if (cal.object.type === "Super") {
        // super.method(...)
        thisVal = env.get("this");
        const prop = cal.computed ? await this.#evalExpr(cal.prop, env) : cal.prop;
        fn = this.#resolveSuperMember(env, prop, cal);
      } else {
        thisVal = await this.#evalExpr(cal.object, env);
        if (cal.optional && thisVal == null) return undefined;
        const prop = cal.computed ? await this.#evalExpr(cal.prop, env) : cal.prop;
        propName = prop;
        // Generator object protocol methods (next/return/throw) are bridged,
        // they don't exist as real properties on the generator object.
        if (thisVal && thisVal.__lcGenObj && !cal.computed &&
          (prop === "next" || prop === "return" || prop === "throw")) {
          const args2 = await this.#evalArgs(node.args, env);
          return await this.#genNext(thisVal, prop, args2[0]);
        }
        fn = await this.#readMember(thisVal, prop, cal);
      }
    } else if (cal.type === "Super") {
      // super(...) inside a constructor
      return await this.#handleSuperCall(env, await this.#evalArgs(node.args, env));
    } else {
      fn = await this.#evalExpr(cal, env);
    }
    if (node.optional && fn == null) return undefined;

    const args = await this.#evalArgs(node.args, env);

    // fn.call / fn.apply / fn.bind on user functions
    if (
      cal.type === "Member" && !cal.computed && propName &&
      (propName === "call" || propName === "apply" || propName === "bind") &&
      thisVal && isUserCallable(thisVal)
    ) {
      if (propName === "call") {
        const target = this.#unwrapBound(thisVal);
        return await this.#invokeAny(target, args.slice(1), args[0]);
      }
      if (propName === "apply") {
        const target = this.#unwrapBound(thisVal);
        const callArgs = Array.isArray(args[1]) ? args[1] : [];
        return await this.#invokeAny(target, callArgs, args[0]);
      }
      // bind
      return {
        __lcBoundFn: { target: this.#unwrapBound(thisVal), thisArg: args[0], preArgs: args.slice(1) },
        __lcName: `${thisVal.__lcName || "anonymous"} (bound)`,
      };
    }

    // bound user functions
    if (fn && fn.__lcBoundFn) {
      const b = fn.__lcBoundFn;
      return await this.#invokeAny(b.target, [...b.preArgs, ...args], b.thisArg);
    }

    // Generator function call → create generator object (body not run yet).
    if (fn && fn.__lcUserGen) {
      return { __lcGenObj: { genFn: fn, closureEnv: fn.__lcEnv, args, thisVal, started: false, finished: false, done: false, pendingNext: null, waitResume: null, sentValue: undefined, throwRequested: false, returnRequested: false, pendingValue: undefined } };
    }

    // Generator object protocol: next / return / throw (bridged asynchronously).
    if (thisVal && thisVal.__lcGenObj && typeof fn === "function" &&
      (propName === "next" || propName === "return" || propName === "throw")) {
      return await this.#genNext(thisVal, propName, args[0]);
    }

    // User function / class method invocation (steppable).
    if (fn && (fn.__lcUserFn || fn.__lcBoundFn)) {
      return await this.#invokeAny(fn, args, thisVal);
    }

    // Native methods that receive user callbacks → interpreted versions.
    const intercepted = await this.#interceptNativeMethod(thisVal, propName, fn, args);
    if (intercepted !== NI_SENTINEL) return intercepted;

    if (typeof fn !== "function") {
      throw new TypeError(`${String(fn)} is not a function`);
    }
    return fn.apply(thisVal, args);
  }

  #unwrapBound(fn) {
    let cur = fn;
    while (cur && cur.__lcBoundFn) cur = cur.__lcBoundFn.target;
    return cur;
  }

  async #invokeAny(fn, args, thisVal) {
    if (fn && fn.__lcUserFn) return await this.#invokeUserFn(fn, args, thisVal);
    if (fn && fn.__lcUserGen) {
      return { __lcGenObj: { genFn: fn, closureEnv: fn.__lcEnv, args, thisVal, started: false, finished: false, done: false, pendingNext: null, waitResume: null, sentValue: undefined, throwRequested: false, returnRequested: false, pendingValue: undefined } };
    }
    if (typeof fn === "function") return fn.apply(thisVal, args);
    throw new TypeError(`${String(fn)} is not a function`);
  }

  async #interceptNativeMethod(thisVal, propName, fn, args) {
    if (!propName || typeof fn !== "function") return NI_SENTINEL;
    const hasUserCb = args.some(isUserCallable);
    if (!hasUserCb) return NI_SENTINEL;

    if (Array.isArray(thisVal) && Array.prototype[propName] === fn) {
      return await this.#arrayMethodWithCallback(thisVal, propName, args);
    }
    if (thisVal instanceof Map && Map.prototype[propName] === fn) {
      if (propName === "forEach" && isUserCallable(args[0])) {
        const cb = args[0];
        for (const [k, v] of thisVal.entries()) {
          await this.#invokeAny(cb, [v, k, thisVal], undefined);
        }
        return undefined;
      }
      return NI_SENTINEL;
    }
    if (thisVal instanceof Set && Set.prototype[propName] === fn) {
      if (propName === "forEach" && isUserCallable(args[0])) {
        const cb = args[0];
        for (const v of thisVal.values()) {
          await this.#invokeAny(cb, [v, v, thisVal], undefined);
        }
        return undefined;
      }
      return NI_SENTINEL;
    }
    if (typeof thisVal === "string" && String.prototype[propName] === fn) {
      return await this.#stringMethodWithCallback(thisVal, propName, args);
    }
    if (thisVal === Array && propName === "from" && fn === Array.from) {
      return await this.#arrayFromWithCallback(args);
    }
    return NI_SENTINEL;
  }

  async #arrayFromWithCallback(args) {
    const src = args[0];
    const cb = args[1];
    let items;
    if (src && src.__lcGenObj) {
      items = await this.#iterateForOf(src);
    } else if (Array.isArray(src)) {
      items = src.slice();
    } else if (src && typeof src.length === "number") {
      items = Array.from(src);
    } else if (src && typeof src[Symbol.iterator] === "function") {
      items = [...src];
    } else {
      items = [];
    }
    if (!cb) return items;
    const out = [];
    for (let i = 0; i < items.length; i++) {
      out.push(await this.#invokeAny(cb, [items[i], i], undefined));
    }
    return out;
  }

  async #arrayMethodWithCallback(arr, name, args) {
    const cb = args[0];
    const self = arr;
    const callCb = async (item, i) => this.#invokeAny(cb, [item, i, self], undefined);

    switch (name) {
      case "map": {
        const out = new Array(self.length);
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue; // holes stay holes
          out[i] = await callCb(self[i], i);
        }
        return out;
      }
      case "filter": {
        const out = [];
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue;
          if (await callCb(self[i], i)) out.push(self[i]);
        }
        return out;
      }
      case "forEach": {
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue;
          await callCb(self[i], i);
        }
        return undefined;
      }
      case "some": {
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue;
          if (await callCb(self[i], i)) return true;
        }
        return false;
      }
      case "every": {
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue;
          if (!(await callCb(self[i], i))) return false;
        }
        return true;
      }
      case "find":
      case "findLast": {
        if (name === "find") {
          for (let i = 0; i < self.length; i++) {
            if (!(i in self)) continue;
            if (await callCb(self[i], i)) return self[i];
          }
          return undefined;
        }
        for (let i = self.length - 1; i >= 0; i--) {
          if (!(i in self)) continue;
          if (await callCb(self[i], i)) return self[i];
        }
        return undefined;
      }
      case "findIndex":
      case "findLastIndex": {
        if (name === "findIndex") {
          for (let i = 0; i < self.length; i++) {
            if (!(i in self)) continue;
            if (await callCb(self[i], i)) return i;
          }
          return -1;
        }
        for (let i = self.length - 1; i >= 0; i--) {
          if (!(i in self)) continue;
          if (await callCb(self[i], i)) return i;
        }
        return -1;
      }
      case "flatMap": {
        const out = [];
        for (let i = 0; i < self.length; i++) {
          if (!(i in self)) continue;
          const r = await callCb(self[i], i);
          if (Array.isArray(r)) out.push(...r);
          else out.push(r);
        }
        return out;
      }
      case "reduce":
      case "reduceRight": {
        let acc;
        let start;
        if (args.length >= 2) {
          acc = args[1];
          start = name === "reduce" ? 0 : self.length - 1;
        } else {
          if (name === "reduce") {
            start = 0;
            while (start < self.length && !(start in self)) start++;
            if (start >= self.length) throw new TypeError("Reduce of empty array with no initial value");
            acc = self[start++];
          } else {
            start = self.length - 1;
            while (start >= 0 && !(start in self)) start--;
            if (start < 0) throw new TypeError("Reduce of empty array with no initial value");
            acc = self[start--];
          }
        }
        if (name === "reduce") {
          for (let i = start; i < self.length; i++) {
            if (!(i in self)) continue;
            acc = await this.#invokeAny(cb, [acc, self[i], i, self], undefined);
          }
        } else {
          for (let i = start; i >= 0; i--) {
            if (!(i in self)) continue;
            acc = await this.#invokeAny(cb, [acc, self[i], i, self], undefined);
          }
        }
        return acc;
      }
      case "sort":
        return await this.#arraySort(self, args[0] && isUserCallable(args[0]) ? args[0] : null);
      default:
        // Unknown method with a user callback — let native code try (it will
        // throw the sync-callback error, which is the honest signal).
        return NI_SENTINEL;
    }
  }

  async #arraySort(arr, cmp) {
    const compare = cmp
      ? async (a, b) => {
        const c = await this.#invokeAny(cmp, [a, b], undefined);
        return c;
      }
      : (a, b) => {
        const sa = String(a);
        const sb = String(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      };

    const n = arr.length;
    const defined = [];
    let undefCount = 0;
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      if (v === undefined) undefCount++;
      else defined.push(v);
    }
    const sorted = await this.#mergeSort(defined, compare);
    for (let i = 0; i < sorted.length; i++) arr[i] = sorted[i];
    for (let i = sorted.length; i < n; i++) arr[i] = undefined;
    return arr;
  }

  async #mergeSort(a, compare) {
    if (a.length <= 1) return a;
    const mid = a.length >> 1;
    const left = await this.#mergeSort(a.slice(0, mid), compare);
    const right = await this.#mergeSort(a.slice(mid), compare);
    const out = [];
    let i = 0;
    let j = 0;
    while (i < left.length && j < right.length) {
      let c = await compare(left[i], right[j]);
      if (typeof c !== "number") c = Number(c);
      if (Number.isNaN(c)) c = 0;
      if (c <= 0) out.push(left[i++]);
      else out.push(right[j++]);
    }
    while (i < left.length) out.push(left[i++]);
    while (j < right.length) out.push(right[j++]);
    return out;
  }

  async #stringMethodWithCallback(str, name, args) {
    const cb = args[1];
    if (!isUserCallable(cb)) return NI_SENTINEL;
    const searchValue = args[0];

    if (name !== "replace" && name !== "replaceAll") return NI_SENTINEL;
    const isGlobal = name === "replaceAll";

    // Collect matches as [startIndex, matchText, captureGroups[]]
    const matches = [];
    if (searchValue instanceof RegExp) {
      const re = new RegExp(searchValue.source, searchValue.flags + (searchValue.flags.includes("g") || isGlobal ? (searchValue.flags.includes("g") ? "" : "g") : ""));
      let m;
      while ((m = re.exec(str)) !== null) {
        matches.push([m.index, m[0], m.slice(1)]);
        if (m[0] === "") re.lastIndex++;
        if (!re.flags.includes("g")) break;
      }
    } else {
      const sv = String(searchValue);
      let idx = str.indexOf(sv);
      if (idx === -1) return str;
      matches.push([idx, sv, []]);
      if (isGlobal) {
        idx = str.indexOf(sv, idx + sv.length);
        while (idx !== -1) {
          matches.push([idx, sv, []]);
          idx = str.indexOf(sv, idx + Math.max(sv.length, 1));
        }
      }
    }
    if (matches.length === 0) return str;

    let out = "";
    let pos = 0;
    for (const [start, matchText, groups] of matches) {
      out += str.slice(pos, start);
      const cbArgs = [matchText, ...groups, start, str];
      const replacement = await this.#invokeAny(cb, cbArgs, undefined);
      out += String(replacement);
      pos = start + matchText.length;
    }
    out += str.slice(pos);
    return out;
  }

  async #evalArgs(argNodes, env) {
    const args = [];
    for (const a of argNodes) {
      if (a.type === "Spread") {
        args.push(...(await this.#evalSpreadValue(await this.#evalExpr(a.arg, env))));
      } else {
        args.push(await this.#evalExpr(a, env));
      }
    }
    return args;
  }

  async #assignTarget(target, op, rhs, env) {
    const combine = (cur) => {
      switch (op) {
        case "=": return rhs;
        case "+=": return cur + rhs;
        case "-=": return cur - rhs;
        case "*=": return cur * rhs;
        case "/=": return cur / rhs;
        case "%=": return cur % rhs;
        default: return rhs;
      }
    };
    if (target.type === "Ident") {
      const next = op === "=" ? rhs : combine(env.get(target.name));
      env.set(target.name, next);
      return next;
    }
    if (target.type === "Member") {
      const obj = await this.#evalExpr(target.object, env);
      const prop = target.computed ? await this.#evalExpr(target.prop, env) : target.prop;
      const next = op === "=" ? rhs : combine(await this.#readMember(obj, prop, target));
      await this.#writeMember(obj, prop, next, env, target);
      return next;
    }
    if (target && target.type === "ArrayLit") {
      // Nested destructuring assignment target
      const vals = Array.isArray(rhs) ? rhs : Array.from(rhs ?? []);
      for (let i = 0; i < target.elements.length; i++) {
        const el = target.elements[i];
        if (!el) continue;
        if (el.type === "Spread") {
          await this.#assignTarget(el.arg, "=", vals.slice(i), env);
          break;
        }
        await this.#assignTarget(el, "=", vals[i], env);
      }
      return rhs;
    }
    if (target && target.type === "ObjectLit") {
      for (const p of target.props) {
        await this.#assignTarget(p.value, "=", rhs?.[p.key], env);
      }
      return rhs;
    }
    throw new SyntaxError("Invalid assignment target");
  }

  // -----------------------------------------------------------------------
  // super.* resolution
  // -----------------------------------------------------------------------

  #resolveSuperMember(env, prop, node = null) {
    const home = env.get(SUPER_HOME);
    const key = node && node.private ? privSym(String(prop)) : prop;
    let cur = Object.getPrototypeOf(home);
    while (cur) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) return cur[key];
      cur = Object.getPrototypeOf(cur);
    }
    throw new TypeError(`Cannot read private member / super member '${String(prop)}'`);
  }

  // -----------------------------------------------------------------------
  // Classes & construction
  // -----------------------------------------------------------------------

  async #evalClass(node, env, declName) {
    // Evaluate super class first.
    let superClass = null; // class record | native function | null
    let superProto = null; // prototype object of the super class
    if (node.superClass) {
      superClass = await this.#evalExpr(node.superClass, env);
      if (!superClass || typeof superClass !== "function") {
        throw new TypeError(`Class extends value '${String(superClass)}' is not a constructor`);
      }
      if (superClass.__lcClass) superProto = superClass.__lcClass.protoObj;
      else superProto = superClass.prototype || Object.prototype;
    }

    const cls = {
      __lcClass: true,
      name: declName || node.name || "anonymous",
      ctorFn: null,
      protoObj: null,
      classFn: null,
      superClass,
      fields: [],
      lexEnv: null,
    };

    const protoObj = Object.create(superProto || Object.prototype);
    cls.protoObj = protoObj;

    // The class object itself is a real function so typeof/instanceof work.
    const classFn = function () {
      throw new TypeError(`Class constructor ${cls.name} cannot be invoked without 'new'`);
    };
    Object.defineProperty(classFn, "name", { value: cls.name, configurable: true });
    classFn.__lcClass = cls;
    // Expose the instance prototype as .prototype so native `instanceof` and
    // user code reading C.prototype work as in real JS.
    classFn.prototype = protoObj;
    cls.classFn = classFn;
    if (superClass && typeof superClass === "function") {
      try { Object.setPrototypeOf(classFn, superClass); } catch { /* ignore */ }
    }
    Object.defineProperty(protoObj, "constructor", { value: classFn, writable: true, configurable: true });

    // Lexical env for field initializers / methods, binding the class name.
    const lexEnv = new Env(env);
    if (node.name) lexEnv.define(node.name, classFn);
    else if (declName) lexEnv.define(declName, classFn);
    cls.lexEnv = lexEnv;

    let hasAccessor = false;
    for (const m of node.members) {
      if (m.kind === "staticBlock") {
        const bEnv = new Env(lexEnv);
        bEnv.define("this", classFn);
        await this.#execBlockBody(m.block.body, bEnv, true);
        continue;
      }
      const key = m.computed ? await this.#evalExpr(m.keyExpr, env) : (m.isPrivate ? privSym(m.key) : m.key);

      if (m.kind === "field") {
        if (m.isStatic) {
          const sEnv = new Env(lexEnv);
          sEnv.define("this", classFn);
          const skey = typeof key === "symbol" ? key : key;
          classFn[skey] = m.init ? await this.#evalExpr(m.init, sEnv) : undefined;
        } else {
          cls.fields.push({ key, init: m.init, keyExpr: m.computed ? m.keyExpr : null, computed: m.computed, env: env });
        }
        continue;
      }

      // method / generator / accessor
      const nameStr = m.isPrivate ? m.key : String(key);
      const makeFn = (params, body) =>
        m.kind === "generator"
          ? this.#makeUserGenFn(nameStr, params, body, lexEnv)
          : this.#makeUserFn(nameStr, params, body, lexEnv, {
            isArrow: false,
            homeProto: m.isStatic ? lexEnv : protoObj,
          });

      const target = m.isStatic ? classFn : protoObj;
      if (m.kind === "get" || m.kind === "set") {
        const fn = makeFn(m.params, m.body);
        const desc = Object.getOwnPropertyDescriptor(target, key) || {
          enumerable: true, configurable: true,
        };
        desc[m.kind] = fn;
        Object.defineProperty(target, key, desc);
        hasAccessor = true;
      } else {
        const fn = makeFn(m.params, m.body);
        target[key] = fn;
      }
      if (m.kind === "method" && m.key === "constructor" && !m.isStatic && !m.computed && !m.isPrivate) {
        cls.ctorFn = protoObj[key];
        // constructor must not live on the prototype as an enumerable method
        delete protoObj.constructor;
        Object.defineProperty(protoObj, "constructor", { value: classFn, writable: true, configurable: true });
      }
    }

    if (hasAccessor) {
      Object.defineProperty(protoObj, "__lcHasAccessor", { value: true, enumerable: false, configurable: true });
    }

    // Bind constructor metadata.
    if (cls.ctorFn) {
      cls.ctorFn.__lcCtorCls = cls;
    }
    return classFn;
  }

  async #runFieldInits(cls, obj) {
    if (!cls.fields.length) return;
    if (!obj.__lcFieldsDone) {
      try {
        Object.defineProperty(obj, "__lcFieldsDone", { value: new Set(), enumerable: false, configurable: true });
      } catch {
        obj.__lcFieldsDone = new Set();
      }
    }
    if (obj.__lcFieldsDone.has(cls)) return;
    obj.__lcFieldsDone.add(cls);
    for (const f of cls.fields) {
      const key = f.computed ? await this.#evalExpr(f.keyExpr, cls.lexEnv) : f.key;
      const fEnv = new Env(cls.lexEnv);
      fEnv.define("this", obj);
      if (cls.protoObj) fEnv.define(SUPER_HOME, cls.protoObj);
      const val = f.init ? await this.#evalExpr(f.init, fEnv) : undefined;
      obj[key] = val;
    }
  }

  async #invokeCtorFn(cls, obj, args, opts = {}) {
    const fn = cls.ctorFn;
    const fnEnv = new Env(fn.__lcEnv);
    fnEnv.define("this", obj);
    fnEnv.define("arguments", args);
    fnEnv.define(SUPER_HOME, cls.protoObj);
    fnEnv.define(CTOR_CLASS, cls);
    if (opts.nativeSuperDone) fnEnv.define(NATIVE_SUPER_DONE, true);
    await this.#bindParams(fn.__lcParams, args, fnEnv);

    this.depth++;
    this.callStack.push(`new ${cls.name}`);
    try {
      if (!cls.superClass && !opts.nativeSuperDone) {
        // No super class: fields are initialized before the constructor body.
        await this.#runFieldInits(cls, obj);
      }
      const sig = await this.#execBlockBody(fn.__lcBody.body, fnEnv, true);
      if (sig instanceof ThrowSignal) throw sig;
      // if class extends something but the body never called super(), do it leniently
      await this.#runFieldInits(cls, obj);
      return sig instanceof ReturnSignal ? sig.value : undefined;
    } finally {
      this.callStack.pop();
      this.depth--;
    }
  }

  async #superConstruct(cls, obj, args) {
    const sc = cls.superClass;
    if (!sc) return;
    if (sc.__lcClass) {
      await this.#runCtorOf(sc.__lcClass, obj, args);
    } else {
      // Native superclass with an existing object: construct a temporary and
      // copy its own properties (best effort, e.g. `extends Error`).
      const tmp = new sc(...args);
      for (const name of Object.getOwnPropertyNames(tmp)) {
        if (name === "__lcFieldsDone") continue;
        try {
          const d = Object.getOwnPropertyDescriptor(tmp, name);
          Object.defineProperty(obj, name, d);
        } catch { /* non-configurable leftovers ignored */ }
      }
    }
  }

  async #runCtorOf(cls, obj, args) {
    if (!cls.ctorFn && !cls.superClass) {
      await this.#runFieldInits(cls, obj);
      return;
    }
    if (!cls.ctorFn) {
      // Implicit constructor: super(...args), then own fields.
      await this.#superConstruct(cls, obj, args);
      await this.#runFieldInits(cls, obj);
      return;
    }
    if (!cls.superClass) {
      await this.#invokeCtorFn(cls, obj, args);
      return;
    }
    const doneBefore = obj.__lcFieldsDone ? obj.__lcFieldsDone.has(cls) : false;
    await this.#invokeCtorFn(cls, obj, args);
    const doneAfter = obj.__lcFieldsDone ? obj.__lcFieldsDone.has(cls) : false;
    if (!doneAfter && !doneBefore) {
      // Body never called super() (lenient): run it, then fields.
      await this.#superConstruct(cls, obj, args);
      await this.#runFieldInits(cls, obj);
    }
  }

  async #handleSuperCall(env, args) {
    const cls = env.get(CTOR_CLASS);
    const obj = env.get("this");
    if (env.has(NATIVE_SUPER_DONE)) {
      // Native super already constructed `this` (Reflect.construct path).
      await this.#runFieldInits(cls, obj);
      return undefined;
    }
    await this.#superConstruct(cls, obj, args);
    await this.#runFieldInits(cls, obj);
    return undefined;
  }

  async #construct(ctor, args) {
    if (ctor && ctor.__lcClass) {
      const cls = ctor.__lcClass;
      if (cls.superClass && !cls.superClass.__lcClass && typeof cls.superClass === "function") {
        // Native super class: let it create the object with the right new.target.
        let inst;
        try {
          inst = Reflect.construct(cls.superClass, args, cls.protoObj);
        } catch {
          inst = Object.create(cls.protoObj);
        }
        await this.#invokeCtorFn(cls, inst, args, { nativeSuperDone: true });
        await this.#runFieldInits(cls, inst);
        return inst;
      }
      const obj = Object.create(cls.protoObj);
      await this.#runCtorOf(cls, obj, args);
      return obj;
    }
    if (ctor && ctor.__lcUserFn) {
      const proto = ctor.prototype && typeof ctor.prototype === "object" ? ctor.prototype : Object.prototype;
      const obj = Object.create(proto);
      const result = await this.#invokeUserFn(ctor, args, obj);
      return result !== null && (typeof result === "object" || typeof result === "function") ? result : obj;
    }
    if (typeof ctor !== "function") {
      throw new TypeError(`${String(ctor)} is not a constructor`);
    }
    return new ctor(...args);
  }
}

const NI_SENTINEL = Symbol("ni-sentinel");
