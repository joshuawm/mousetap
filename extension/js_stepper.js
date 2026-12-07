// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Zero-dependency, MV3 CSP-safe (no eval / no new Function) JavaScript parser &
// async line-stepping interpreter for LeetCode solutions.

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
class BreakSignal {}
class ContinueSignal {}
class AbortDebugError extends Error {
  constructor() {
    super("Debug session stopped");
    this.isAbort = true;
  }
}

// ============================================================================
// Tokenizer
// ============================================================================

const KEYWORDS = new Set([
  "var", "let", "const", "function", "return", "if", "else", "while", "do",
  "for", "of", "in", "break", "continue", "new", "typeof", "void", "delete",
  "instanceof", "true", "false", "null", "undefined", "try", "catch", "finally",
  "throw", "this",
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

    // Identifier or keyword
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
    if (t.type === "kw") {
      if (t.value === "var" || t.value === "let" || t.value === "const") {
        return this.parseVarDecl(true);
      }
      if (t.value === "function") return this.parseFunctionDecl();
      if (t.value === "return") return this.parseReturn();
      if (t.value === "if") return this.parseIf();
      if (t.value === "while") return this.parseWhile();
      if (t.value === "do") return this.parseDoWhile();
      if (t.value === "for") return this.parseFor();
      if (t.value === "break") {
        this.next();
        this.consumeSemi();
        return { type: "Break", line: t.line };
      }
      if (t.value === "continue") {
        this.next();
        this.consumeSemi();
        return { type: "Continue", line: t.line };
      }
      if (t.value === "throw") {
        this.next();
        const arg = this.parseExpression();
        this.consumeSemi();
        return { type: "Throw", arg, line: t.line };
      }
      if (t.value === "try") return this.parseTry();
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
        if (!this.match("op", ",")) break;
      }
      this.expect("op", "]");
      return { type: "ArrayPattern", elements };
    }
    if (t.type === "op" && t.value === "{") {
      this.next();
      const props = [];
      while (!(this.peek().type === "op" && this.peek().value === "}")) {
        const key = this.expect("ident").value;
        let target = { type: "IdentPattern", name: key };
        if (this.match("op", ":")) {
          target = this.parsePattern();
        }
        props.push({ key, target });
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
    const name = this.expect("ident").value;
    const params = this.parseParamList();
    const body = this.parseBlock();
    return { type: "FuncDecl", name, params, body, line: kw.line };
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
        catchParam = this.expect("ident").value;
        this.expect("op", ")");
      }
      catchBlock = this.parseBlock();
    }
    if (this.match("kw", "finally")) {
      finallyBlock = this.parseBlock();
    }
    return { type: "Try", block, catchParam, catchBlock, finallyBlock, line: kw.line };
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
        const prop = this.next().value;
        expr = { type: "Member", object: expr, prop, computed: false, optional: false, line: expr.line };
      } else if (this.match("op", "?.")) {
        if (this.match("op", "[")) {
          const prop = this.parseExpression();
          this.expect("op", "]");
          expr = { type: "Member", object: expr, prop, computed: true, optional: true, line: expr.line };
        } else if (this.peek().type === "op" && this.peek().value === "(") {
          const args = this.parseArgs();
          expr = { type: "Call", callee: expr, args, optional: true, line: expr.line };
        } else {
          const prop = this.next().value;
          expr = { type: "Member", object: expr, prop, computed: false, optional: true, line: expr.line };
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

  parsePrimary() {
    const t = this.peek();

    if (t.type === "number" || t.type === "string") {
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
      if (t.value === "function") {
        this.next();
        const name = this.peek().type === "ident" ? this.next().value : "";
        const params = this.parseParamList();
        const body = this.parseBlock();
        return { type: "FuncExpr", name, params, body, line: t.line };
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
        if (this.match("op", "...")) {
          props.push({ spread: true, arg: this.parseAssignment() });
        } else if (this.match("op", "[")) {
          const keyExpr = this.parseExpression();
          this.expect("op", "]");
          this.expect("op", ":");
          const value = this.parseAssignment();
          props.push({ computed: true, keyExpr, value });
        } else {
          const keyTok = this.next();
          const key = String(keyTok.value);
          if (this.match("op", ":")) {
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
        if (k === "this") continue;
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

export function deserializeLeetCodeArgs(metaData, testCase) {
  const lines = String(testCase || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const params = Array.isArray(metaData?.params) ? metaData.params : [];
  if (params.length === 0) {
    return lines.map((l) => JSON.parse(l));
  }
  return params.map((p, idx) => {
    const raw = lines[idx];
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(raw);
    if (p.type === "TreeNode") return buildTreeFromArray(parsed);
    if (p.type === "ListNode") return buildListFromArray(parsed);
    return parsed;
  });
}

export function serializeLeetCodeReturn(metaData, val) {
  const retType = metaData?.return?.type || "";
  if (retType === "TreeNode" || val instanceof TreeNode) {
    return val ? serializeTreeSummary(val) : [];
  }
  if (retType === "ListNode" || val instanceof ListNode) {
    return val ? serializeListSummary(val) : [];
  }
  return summarizeValue(val);
}

// ============================================================================
// Async Stepping Interpreter
// ============================================================================

export class JsSteppingSession {
  constructor({ code, metaData, testCase, breakpoints = [], onEvent }) {
    this.code = code;
    this.metaData = metaData || {};
    this.testCase = testCase || "";
    this.breakpoints = new Set(breakpoints.map(Number));
    this.onEvent = onEvent;

    this.mode = "continue"; // 'continue' | 'stepOver' | 'stepInto' | 'stepOut'
    this.targetDepth = 0;
    this.depth = 0;
    this.callStack = ["<module>"];
    this.aborted = false;
    this.stepCount = 0;
    this.maxSteps = 50000;
    this.stdoutBuf = "";

    this.pausedEnv = null;
    this.resumeResolver = null;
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
      Math,
      Array,
      Object,
      Number,
      String,
      Boolean,
      JSON,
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
      RegExp,
      Date,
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
      const tokens = tokenize(this.code);
      const ast = new Parser(tokens).parseProgram();

      // Execute top-level declarations without stepping (defining solution function).
      const prevMode = this.mode;
      this.mode = "silent";
      await this.#execBlockBody(ast.body, this.globalEnv, true);
      this.mode = prevMode;

      // Locate target LeetCode entry function.
      let fnName = this.metaData?.name;
      let targetFn = fnName && this.globalEnv.has(fnName) ? this.globalEnv.get(fnName) : null;
      if (typeof targetFn !== "function") {
        // Fallback: first user-defined function in globalEnv.
        for (const [k, v] of this.globalEnv.vars.entries()) {
          if (v && typeof v === "function" && v.__lcUserFn) {
            fnName = k;
            targetFn = v;
            break;
          }
        }
      }
      if (typeof targetFn !== "function") {
        throw new Error(
          fnName
            ? `Function '${fnName}' not found in code.`
            : "No user function found to execute."
        );
      }

      const args = deserializeLeetCodeArgs(this.metaData, this.testCase);
      const rawReturn = await this.#invokeUserFn(targetFn, args, undefined);
      returnValue = serializeLeetCodeReturn(this.metaData, rawReturn);
    } catch (err) {
      if (err?.isAbort) {
        error = "Stopped by user";
      } else {
        error = err?.message || String(err);
      }
    }

    this.onEvent({
      event: "exited",
      returnValue,
      stdout: this.#flushStdout(),
      error,
    });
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
      const val = await this.#evalExpr(exprAst, this.pausedEnv);
      this.onEvent({ event: "evalResult", result: summarizeValue(val) });
    } catch (err) {
      this.onEvent({ event: "evalResult", result: null, error: err?.message || String(err) });
    } finally {
      this.mode = prevMode;
    }
  }

  async #maybePause(line, env) {
    if (this.aborted) throw new AbortDebugError();
    if (++this.stepCount > this.maxSteps) {
      throw new Error(`Execution exceeded ${this.maxSteps} steps (possible infinite loop).`);
    }
    if (this.mode === "silent") return;

    const hitBp = this.breakpoints.has(line);
    const shouldStop =
      hitBp ||
      this.mode === "stepInto" ||
      (this.mode === "stepOver" && this.depth <= this.targetDepth) ||
      (this.mode === "stepOut" && this.depth <= this.targetDepth);

    if (!shouldStop) return;

    this.pausedEnv = env;
    const rawLocals = env.collectLocals(this.globalEnv);
    const locals = {};
    for (const [k, v] of Object.entries(rawLocals)) {
      locals[k] = summarizeValue(v);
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
    if (this.aborted) throw new AbortDebugError();
  }

  async #execBlockBody(stmts, env, hoistFuncs = false) {
    if (hoistFuncs) {
      for (const s of stmts) {
        if (s.type === "FuncDecl") {
          env.define(s.name, this.#makeUserFn(s.name, s.params, s.body, env));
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

  #makeUserFn(name, params, body, closureEnv) {
    const self = this;
    const fn = function (...args) {
      // Synchronous fallback when called from native methods like Array.prototype.sort / map.
      throw new Error(
        `Async debug callback '${name || "anonymous"}' cannot be invoked synchronously from native array methods in BrowserJS mode.`
      );
    };
    fn.__lcUserFn = true;
    fn.__lcName = name || "anonymous";
    fn.__lcParams = params;
    fn.__lcBody = body;
    fn.__lcEnv = closureEnv;
    return fn;
  }

  async #invokeUserFn(fn, args, thisVal) {
    const fnEnv = new Env(fn.__lcEnv);
    fnEnv.define("this", thisVal);
    for (let i = 0; i < fn.__lcParams.length; i++) {
      const p = fn.__lcParams[i];
      if (p.rest) {
        this.#bindPattern(p.pattern, args.slice(i), fnEnv, true);
        break;
      }
      let val = args[i];
      if (val === undefined && p.defaultVal) {
        val = await this.#evalExpr(p.defaultVal, fnEnv);
      }
      this.#bindPattern(p.pattern, val, fnEnv, true);
    }

    this.depth++;
    this.callStack.push(fn.__lcName || "<anonymous>");
    try {
      if (fn.__lcBody.type === "Block") {
        const sig = await this.#execBlockBody(fn.__lcBody.body, fnEnv, true);
        if (sig instanceof ReturnSignal) return sig.value;
        return undefined;
      }
      return await this.#evalExpr(fn.__lcBody, fnEnv);
    } finally {
      this.callStack.pop();
      this.depth--;
    }
  }

  #bindPattern(pattern, value, env, isDefine) {
    if (pattern.type === "IdentPattern") {
      if (isDefine) env.define(pattern.name, value);
      else env.set(pattern.name, value);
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
        this.#bindPattern(el, arr[i], env, isDefine);
      }
      return;
    }
    if (pattern.type === "ObjectPattern") {
      const obj = value ?? {};
      for (const prop of pattern.props) {
        this.#bindPattern(prop.target, obj[prop.key], env, isDefine);
      }
    }
  }

  async #execStmt(node, env) {
    if (!node || node.type === "Empty") return null;

    if (node.type === "Block") {
      const blockEnv = new Env(env);
      return await this.#execBlockBody(node.body, blockEnv, true);
    }

    if (node.type === "FuncDecl") {
      env.define(node.name, this.#makeUserFn(node.name, node.params, node.body, env));
      return null;
    }

    // Pause before executing statement.
    await this.#maybePause(node.line, env);

    switch (node.type) {
      case "VarDecl":
        for (const d of node.decls) {
          const val = d.init ? await this.#evalExpr(d.init, env) : undefined;
          this.#bindPattern(d.pattern, val, env, true);
        }
        return null;

      case "ExprStmt":
        await this.#evalExpr(node.expr, env);
        return null;

      case "Return": {
        const val = node.value ? await this.#evalExpr(node.value, env) : undefined;
        return new ReturnSignal(val);
      }

      case "Break":
        return new BreakSignal();

      case "Continue":
        return new ContinueSignal();

      case "Throw": {
        const errVal = await this.#evalExpr(node.arg, env);
        throw errVal instanceof Error ? errVal : new Error(String(errVal));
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
          if (sig instanceof ReturnSignal) return sig;
          if (sig instanceof BreakSignal) break;
          await this.#maybePause(node.line, env);
        }
        return null;
      }

      case "DoWhile": {
        do {
          const sig = await this.#execStmt(node.body, env);
          if (sig instanceof ReturnSignal) return sig;
          if (sig instanceof BreakSignal) break;
        } while (await this.#evalExpr(node.test, env));
        return null;
      }

      case "For": {
        const loopEnv = new Env(env);
        if (node.init) {
          if (node.init.type === "VarDecl") {
            for (const d of node.init.decls) {
              const val = d.init ? await this.#evalExpr(d.init, loopEnv) : undefined;
              this.#bindPattern(d.pattern, val, loopEnv, true);
            }
          } else {
            await this.#evalExpr(node.init, loopEnv);
          }
        }
        while (node.test ? await this.#evalExpr(node.test, loopEnv) : true) {
          const sig = await this.#execStmt(node.body, loopEnv);
          if (sig instanceof ReturnSignal) return sig;
          if (sig instanceof BreakSignal) break;
          if (node.update) await this.#evalExpr(node.update, loopEnv);
          await this.#maybePause(node.line, loopEnv);
        }
        return null;
      }

      case "ForOf": {
        const iter = await this.#evalExpr(node.iterable, env);
        for (const item of iter) {
          const iterEnv = new Env(env);
          this.#bindPattern(node.pattern, item, iterEnv, true);
          const sig = await this.#execStmt(node.body, iterEnv);
          if (sig instanceof ReturnSignal) return sig;
          if (sig instanceof BreakSignal) break;
        }
        return null;
      }

      case "ForIn": {
        const obj = await this.#evalExpr(node.object, env);
        for (const key in obj) {
          const iterEnv = new Env(env);
          this.#bindPattern(node.pattern, key, iterEnv, true);
          const sig = await this.#execStmt(node.body, iterEnv);
          if (sig instanceof ReturnSignal) return sig;
          if (sig instanceof BreakSignal) break;
        }
        return null;
      }

      case "Try": {
        let sig = null;
        try {
          sig = await this.#execStmt(node.block, env);
        } catch (err) {
          if (err?.isAbort) throw err;
          if (node.catchBlock) {
            const catchEnv = new Env(env);
            if (node.catchParam) catchEnv.define(node.catchParam, err);
            sig = await this.#execStmt(node.catchBlock, catchEnv);
          } else {
            throw err;
          }
        } finally {
          if (node.finallyBlock) {
            await this.#execStmt(node.finallyBlock, env);
          }
        }
        return sig;
      }

      default:
        throw new Error(`Unsupported statement type: ${node.type}`);
    }
  }

  async #evalExpr(node, env) {
    if (!node) return undefined;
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
          if (el.type === "Spread") arr.push(...(await this.#evalExpr(el.arg, env)));
          else arr.push(await this.#evalExpr(el, env));
        }
        return arr;
      }

      case "ObjectLit": {
        const obj = {};
        for (const p of node.props) {
          if (p.spread) {
            Object.assign(obj, await this.#evalExpr(p.arg, env));
          } else {
            const key = p.computed ? await this.#evalExpr(p.keyExpr, env) : p.key;
            obj[key] = await this.#evalExpr(p.value, env);
          }
        }
        return obj;
      }

      case "FuncExpr":
      case "ArrowFunc":
        return this.#makeUserFn(node.name || "", node.params, node.body, env);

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
        if (node.op === "??") return left ?? (await this.#evalExpr(node.right, env));
        return left;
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
          const oldVal = obj[prop];
          const nextVal = oldVal + delta;
          obj[prop] = nextVal;
          return node.prefix ? nextVal : oldVal;
        }
        throw new SyntaxError("Invalid update target");
      }

      case "Binary": {
        const l = await this.#evalExpr(node.left, env);
        const r = await this.#evalExpr(node.right, env);
        switch (node.op) {
          case "+": return l + r;
          case "-": return l - r;
          case "*": return l * r;
          case "/": return l / r;
          case "%": return l % r;
          case "**": return l ** r;
          case "==": return l == r;
          case "!=": return l != r;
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
          case "instanceof": return l instanceof r;
          default: throw new Error(`Unsupported binary op: ${node.op}`);
        }
      }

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
        return await this.#assignTarget(node.left, node.op, rhs, env);
      }

      case "Member": {
        const obj = await this.#evalExpr(node.object, env);
        if (node.optional && obj == null) return undefined;
        const prop = node.computed ? await this.#evalExpr(node.prop, env) : node.prop;
        return obj[prop];
      }

      case "New": {
        const ctor = await this.#evalExpr(node.callee, env);
        const args = await this.#evalArgs(node.args, env);
        return new ctor(...args);
      }

      case "Call": {
        let thisVal = undefined;
        let fn;
        if (node.callee.type === "Member") {
          thisVal = await this.#evalExpr(node.callee.object, env);
          if (node.callee.optional && thisVal == null) return undefined;
          const prop = node.callee.computed
            ? await this.#evalExpr(node.callee.prop, env)
            : node.callee.prop;
          fn = thisVal[prop];
        } else {
          fn = await this.#evalExpr(node.callee, env);
        }
        if (node.optional && fn == null) return undefined;
        const args = await this.#evalArgs(node.args, env);
        if (fn && fn.__lcUserFn) {
          return await this.#invokeUserFn(fn, args, thisVal);
        }
        if (typeof fn !== "function") {
          throw new TypeError(`${String(fn)} is not a function`);
        }
        return fn.apply(thisVal, args);
      }

      default:
        throw new Error(`Unsupported expression type: ${node.type}`);
    }
  }

  async #evalArgs(argNodes, env) {
    const args = [];
    for (const a of argNodes) {
      if (a.type === "Spread") args.push(...(await this.#evalExpr(a.arg, env)));
      else args.push(await this.#evalExpr(a, env));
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
      const next = op === "=" ? rhs : combine(obj[prop]);
      obj[prop] = next;
      return next;
    }
    throw new SyntaxError("Invalid assignment target");
  }
}
