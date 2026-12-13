#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
/**
 * Resident JavaScript debug daemon & browser-Worker-compatible debugger core
 * for LeetCode problems.
 *
 * Protocol: line-delimited JSON over stdin/stdout (Node) or SharedArrayBuffer
 *           + postMessage (Chrome Extension Web Worker).
 * Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
 * Events:   ready, stopped, evalResult, exited, error.
 *
 * Zero external dependencies. Synchronous stepping preserves native JS
 * recursion, callbacks (.map/.sort/.forEach), constructors, and try/catch.
 */

import {
  ListNode,
  TreeNode,
  deserializeArgs,
  generateHarness,
  parseMetaData,
  serializeReturn,
  summarizeValue,
} from "./harness_js.mjs";

// ---------------------------------------------------------------------------
// 1. Lightweight JS Lexer (exact 1-based line numbers)
// ---------------------------------------------------------------------------

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "export", "extends",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "of", "return", "static", "super", "switch", "this", "throw",
  "try", "typeof", "var", "void", "while", "with", "yield",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "instanceof", "typeof", "void",
  "delete", "new", "else", "do", "yield", "await", "of",
]);

const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "+=", "-=", "*=", "/=", "%=",
  "**=", "<<=", ">>=", ">>>=", "&=", "^=", "|=", "&&=", "||=", "??=",
  "!", "~", "+", "-", "*", "/", "%", "**", "<", ">", "<=", ">=", "==",
  "!=", "===", "!==", "&", "|", "^", "&&", "||", "??", "=>", "...",
]);

const MULTI_PUNCT = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=",
  "...", "<=", ">=", "==", "!=", "&&", "||", "??", "++", "--", "<<", ">>",
  "**", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "=>", "?.",
];

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 || // _
    c === 36 || // $
    c > 127
  );
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function canPrecedeRegex(prevTok) {
  if (!prevTok) return true;
  if (prevTok.type === "keyword") return REGEX_PREV_KEYWORDS.has(prevTok.value);
  if (prevTok.type === "punct") return REGEX_PREV_PUNCT.has(prevTok.value);
  return false;
}

export function tokenizeJs(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let lastSig = null;

  const push = (type, value, start, end, tokLine) => {
    const tok = { type, value, start, end, line: tokLine };
    tokens.push(tok);
    if (type !== "ws" && type !== "comment") {
      lastSig = tok;
    }
  };

  while (i < n) {
    const ch = src[i];
    const start = i;
    const tokLine = line;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      while (
        i < n &&
        (src[i] === " " || src[i] === "\t" || src[i] === "\r" || src[i] === "\n" || src[i] === "\f" || src[i] === "\v")
      ) {
        if (src[i] === "\n") line++;
        i++;
      }
      push("ws", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Line comment
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      push("comment", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Block comment
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      if (i < n) i += 2;
      push("comment", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Strings (' or ")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (src[i] === "\n") line++;
        i++;
      }
      if (i < n) i++;
      push("string", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Template literal (`...${...}...`)
    if (ch === "`") {
      i++;
      let braceDepth = 0;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          if (src[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") {
          line++;
          i++;
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          braceDepth++;
          i += 2;
          continue;
        }
        if (braceDepth > 0) {
          if (c === "{") braceDepth++;
          else if (c === "}") braceDepth--;
          else if (c === "'" || c === '"') {
            const q = c;
            i++;
            while (i < n && src[i] !== q) {
              if (src[i] === "\\") { i += 2; continue; }
              if (src[i] === "\n") line++;
              i++;
            }
          }
          i++;
          continue;
        }
        if (c === "`") {
          i++;
          break;
        }
        i++;
      }
      push("template", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Regex literal
    if (ch === "/" && canPrecedeRegex(lastSig)) {
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          break;
        } else if (c === "\n") {
          line++;
          break;
        }
        i++;
      }
      while (i < n && isIdentPart(src[i])) i++;
      push("regex", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Number
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && i + 1 < n && src[i + 1] >= "0" && src[i + 1] <= "9")
    ) {
      while (i < n && /[0-9a-fA-FxXoObBn._]/.test(src[i])) {
        if ((src[i] === "e" || src[i] === "E") && (src[i + 1] === "+" || src[i + 1] === "-")) {
          i += 2;
          continue;
        }
        i++;
      }
      push("number", src.slice(start, i), start, i, tokLine);
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      i++;
      while (i < n && isIdentPart(src[i])) i++;
      const word = src.slice(start, i);
      push(KEYWORDS.has(word) ? "keyword" : "ident", word, start, i, tokLine);
      continue;
    }

    // Multi-char punctuators
    let matched = null;
    for (const p of MULTI_PUNCT) {
      if (src.startsWith(p, i)) {
        matched = p;
        break;
      }
    }
    if (matched) {
      i += matched.length;
      push("punct", matched, start, i, tokLine);
      continue;
    }

    i++;
    push("punct", ch, start, i, tokLine);
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// 2. Statement & Function Instrumentor
// ---------------------------------------------------------------------------

/**
 * Instrument user JS code so every statement inside user functions calls
 * `__lc_step(line, fnName, localsFn, evalFn)` and every function entry/exit
 * calls `__lc_enter(fnName)` / `__lc_exit()`.
 *
 * Line numbers passed to `__lc_step` are exact 1-based user line numbers.
 */
export function instrumentJs(userCode) {
  const normalized = userCode.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawTokens = tokenizeJs(normalized);
  // Significant tokens only (no ws/comment) for structural parsing,
  // while referencing offsets into `normalized`.
  const sig = rawTokens.filter((t) => t.type !== "ws" && t.type !== "comment");

  // Edits are { pos, order, text } applied in reverse position order.
  // `order` disambiguates multiple insertions at the exact same char offset.
  const edits = [];
  let seq = 0;
  const insertAt = (pos, text) => {
    edits.push({ pos, order: seq++, text });
  };

  function findMatching(idx, open, close) {
    let depth = 0;
    for (let k = idx; k < sig.length; k++) {
      const v = sig[k].value;
      if (v === open) depth++;
      else if (v === close) {
        depth--;
        if (depth === 0) return k;
      }
    }
    return sig.length - 1;
  }

  // Extract bound identifier names from a parameter list or destructuring pattern
  // spanning sig[startIdx..endIdx] (inclusive).
  function extractBindings(startIdx, endIdx, out) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];
      if (!t) break;
      if (t.value === "...") {
        i++;
        continue;
      }
      if (t.value === "[") {
        const close = findMatching(i, "[", "]");
        extractBindings(i + 1, close - 1, out);
        i = close + 1;
        // Skip default `= expr`
        if (i <= endIdx && sig[i].value === "=") {
          i = skipExpressionInList(i + 1, endIdx);
        }
        continue;
      }
      if (t.value === "{") {
        const close = findMatching(i, "{", "}");
        extractObjectBindings(i + 1, close - 1, out);
        i = close + 1;
        if (i <= endIdx && sig[i].value === "=") {
          i = skipExpressionInList(i + 1, endIdx);
        }
        continue;
      }
      if (t.type === "ident") {
        out.add(t.value);
        i++;
        if (i <= endIdx && sig[i].value === "=") {
          i = skipExpressionInList(i + 1, endIdx);
        }
        continue;
      }
      i++;
    }
  }

  function extractObjectBindings(startIdx, endIdx, out) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];
      if (!t) break;
      if (t.value === "...") {
        i++;
        if (i <= endIdx && sig[i].type === "ident") {
          out.add(sig[i].value);
          i++;
        }
        continue;
      }
      if (t.type === "ident" || t.type === "string" || t.type === "number") {
        if (i + 1 <= endIdx && sig[i + 1].value === ":") {
          // key: target
          i += 2;
          if (i <= endIdx) {
            if (sig[i].value === "{") {
              const close = findMatching(i, "{", "}");
              extractObjectBindings(i + 1, close - 1, out);
              i = close + 1;
            } else if (sig[i].value === "[") {
              const close = findMatching(i, "[", "]");
              extractBindings(i + 1, close - 1, out);
              i = close + 1;
            } else if (sig[i].type === "ident") {
              out.add(sig[i].value);
              i++;
            }
          }
        } else if (t.type === "ident") {
          out.add(t.value);
          i++;
        } else {
          i++;
        }
        if (i <= endIdx && sig[i].value === "=") {
          i = skipExpressionInList(i + 1, endIdx);
        }
        continue;
      }
      i++;
    }
  }

  function skipExpressionInList(startIdx, endIdx) {
    let i = startIdx;
    let p = 0, b = 0, c = 0;
    while (i <= endIdx) {
      const v = sig[i].value;
      if (v === "(") p++;
      else if (v === ")") p--;
      else if (v === "[") b++;
      else if (v === "]") b--;
      else if (v === "{") c++;
      else if (v === "}") c--;
      else if (v === "," && p === 0 && b === 0 && c === 0) {
        return i + 1;
      }
      i++;
    }
    return endIdx + 1;
  }

  // Extract variable names declared by a `var`/`let`/`const` declaration
  // starting at sig[declIdx] (`var`/`let`/`const`) up to `limitIdx`.
  function extractVarDeclBindings(declIdx, limitIdx, out) {
    let i = declIdx + 1;
    let p = 0, b = 0, c = 0;
    while (i <= limitIdx) {
      const t = sig[i];
      if (!t) break;
      const v = t.value;
      if (p === 0 && b === 0 && c === 0) {
        if (v === ";" || (t.type === "keyword" && (v === "of" || v === "in"))) {
          break;
        }
        if (v === "[") {
          const close = findMatching(i, "[", "]");
          extractBindings(i + 1, close - 1, out);
          i = close + 1;
          continue;
        }
        if (v === "{") {
          const close = findMatching(i, "{", "}");
          extractObjectBindings(i + 1, close - 1, out);
          i = close + 1;
          continue;
        }
        if (t.type === "ident") {
          out.add(t.value);
          i++;
          // Skip initializer `= expr` until top-level `,` or `;`
          if (i <= limitIdx && sig[i].value === "=") {
            i++;
            while (i <= limitIdx) {
              const sv = sig[i].value;
              if (sv === "(") p++;
              else if (sv === ")") p--;
              else if (sv === "[") b++;
              else if (sv === "]") b--;
              else if (sv === "{") c++;
              else if (sv === "}") c--;
              else if (p === 0 && b === 0 && c === 0 && (sv === "," || sv === ";")) {
                break;
              }
              i++;
            }
          }
          continue;
        }
      }
      if (v === "(") p++;
      else if (v === ")") p--;
      else if (v === "[") b++;
      else if (v === "]") b--;
      else if (v === "{") c++;
      else if (v === "}") c--;
      i++;
    }
  }

  function makeStepCall(lineNo, fnName, scopeVars) {
    const names = Array.from(scopeVars).filter(
      (n) => !n.startsWith("__lc_")
    );
    const body = names
      .map((n) => `try{_o[${JSON.stringify(n)}]=${n};}catch{}`)
      .join("");
    return `__lc_step(${lineNo},${JSON.stringify(fnName)},()=>{const _o={};${body}return _o;},(__e)=>eval(__e))`;
  }

  // Collect all `var`/`let`/`const` bindings declared directly in a block
  // (not descending into nested functions).
  function collectBlockVars(openBraceIdx, closeBraceIdx, out) {
    let i = openBraceIdx + 1;
    while (i < closeBraceIdx) {
      const t = sig[i];
      if (t.type === "keyword" && (t.value === "var" || t.value === "let" || t.value === "const")) {
        extractVarDeclBindings(i, closeBraceIdx - 1, out);
      } else if (t.type === "keyword" && t.value === "function") {
        // Record nested function name, skip its body
        if (i + 1 < closeBraceIdx && sig[i + 1].type === "ident") {
          out.add(sig[i + 1].value);
        }
        const lp = sig.findIndex((x, idx) => idx > i && x.value === "(");
        if (lp !== -1 && lp < closeBraceIdx) {
          const rp = findMatching(lp, "(", ")");
          if (rp + 1 < closeBraceIdx && sig[rp + 1].value === "{") {
            i = findMatching(rp + 1, "{", "}") + 1;
            continue;
          }
        }
      } else if (t.value === "{") {
        // Don't pull nested block `let`/`const` into outer scope;
        // nested blocks collect their own when instrumented.
        i = findMatching(i, "{", "}") + 1;
        continue;
      }
      i++;
    }
  }

  // Find the end token index (inclusive) of a single statement starting at `idx`,
  // bounded by `limitIdx`.
  function findStatementEnd(idx, limitIdx) {
    const t = sig[idx];
    if (!t || idx > limitIdx) return idx;

    // Empty statement
    if (t.value === ";") return idx;

    // Block statement
    if (t.value === "{") return findMatching(idx, "{", "}");

    // if (...) stmt [else stmt]
    if (t.type === "keyword" && t.value === "if") {
      const lp = idx + 1;
      if (lp <= limitIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        let end = findStatementEnd(rp + 1, limitIdx);
        if (end + 1 <= limitIdx && sig[end + 1].type === "keyword" && sig[end + 1].value === "else") {
          end = findStatementEnd(end + 2, limitIdx);
        }
        return end;
      }
    }

    // for (...) stmt  /  while (...) stmt
    if (t.type === "keyword" && (t.value === "for" || t.value === "while")) {
      let lp = idx + 1;
      if (t.value === "for" && lp <= limitIdx && sig[lp].value === "await") lp++;
      if (lp <= limitIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        return findStatementEnd(rp + 1, limitIdx);
      }
    }

    // do stmt while (...);
    if (t.type === "keyword" && t.value === "do") {
      const bodyEnd = findStatementEnd(idx + 1, limitIdx);
      let k = bodyEnd + 1;
      if (k <= limitIdx && sig[k].value === "while" && k + 1 <= limitIdx && sig[k + 1].value === "(") {
        k = findMatching(k + 1, "(", ")");
        if (k + 1 <= limitIdx && sig[k + 1].value === ";") k++;
        return k;
      }
      return bodyEnd;
    }

    // switch (...) { ... }
    if (t.type === "keyword" && t.value === "switch") {
      const lp = idx + 1;
      if (lp <= limitIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        if (rp + 1 <= limitIdx && sig[rp + 1].value === "{") {
          return findMatching(rp + 1, "{", "}");
        }
      }
    }

    // try { ... } [catch (...) { ... }] [finally { ... }]
    if (t.type === "keyword" && t.value === "try") {
      let end = idx + 1 <= limitIdx && sig[idx + 1].value === "{"
        ? findMatching(idx + 1, "{", "}")
        : idx;
      if (end + 1 <= limitIdx && sig[end + 1].value === "catch") {
        let k = end + 2;
        if (k <= limitIdx && sig[k].value === "(") {
          k = findMatching(k, "(", ")") + 1;
        }
        if (k <= limitIdx && sig[k].value === "{") {
          end = findMatching(k, "{", "}");
        }
      }
      if (end + 1 <= limitIdx && sig[end + 1].value === "finally") {
        if (end + 2 <= limitIdx && sig[end + 2].value === "{") {
          end = findMatching(end + 2, "{", "}");
        }
      }
      return end;
    }

    // function declaration
    if (
      (t.type === "keyword" && t.value === "function") ||
      (t.type === "keyword" && t.value === "async" && idx + 1 <= limitIdx && sig[idx + 1].value === "function")
    ) {
      let k = t.value === "async" ? idx + 2 : idx + 1;
      if (k <= limitIdx && sig[k].value === "*") k++;
      if (k <= limitIdx && sig[k].type === "ident") k++;
      if (k <= limitIdx && sig[k].value === "(") {
        const rp = findMatching(k, "(", ")");
        if (rp + 1 <= limitIdx && sig[rp + 1].value === "{") {
          return findMatching(rp + 1, "{", "}");
        }
      }
    }

    // class declaration
    if (t.type === "keyword" && t.value === "class") {
      let k = idx + 1;
      while (k <= limitIdx && sig[k].value !== "{") k++;
      if (k <= limitIdx && sig[k].value === "{") {
        return findMatching(k, "{", "}");
      }
    }

    // General expression / return / throw / break / continue / var / let / const statement.
    // Ends at top-level `;` or ASI newline boundary.
    let i = idx;
    let p = 0, b = 0, c = 0;
    while (i <= limitIdx) {
      const cur = sig[i];
      const v = cur.value;
      if (v === "(") p++;
      else if (v === ")") p--;
      else if (v === "[") b++;
      else if (v === "]") b--;
      else if (v === "{") c++;
      else if (v === "}") c--;
      else if (v === ";" && p === 0 && b === 0 && c === 0) {
        return i;
      }

      if (p === 0 && b === 0 && c === 0 && i < limitIdx) {
        const next = sig[i + 1];
        // ASI check: if next token is on a new line, and current token can end a statement,
        // and next token can start a new statement (not a binary operator / `.` / `(` / `[` / `:` / `?` / `,`).
        if (next.line > cur.line && canEndStatement(cur, next)) {
          return i;
        }
      }
      i++;
    }
    return limitIdx;
  }

  function canEndStatement(cur, next) {
    // Current token cannot end a statement if it's an infix/prefix operator or opener
    const noEndPunct = new Set([
      "(", "[", "{", ",", ":", "?", "=", "+=", "-=", "*=", "/=", "%=",
      "**=", "&=", "|=", "^=", "&&=", "||=", "??=", "+", "-", "*", "/",
      "%", "**", "<", ">", "<=", ">=", "==", "!=", "===", "!==", "&&",
      "||", "??", "&", "|", "^", "=>", ".", "?.", "!", "~", "...",
    ]);
    if (cur.type === "punct" && noEndPunct.has(cur.value)) return false;
    if (
      cur.type === "keyword" &&
      ["if", "for", "while", "else", "do", "switch", "try", "catch", "finally",
       "var", "let", "const", "function", "class", "new", "typeof", "void",
       "delete", "in", "of", "instanceof", "case", "throw", "await", "async"].includes(cur.value)
    ) {
      return false;
    }

    // Next token continues the expression if it's a continuation operator
    const contPunct = new Set([
      ".", "?.", "?", ":", "&&", "||", "??", "==", "!=", "===", "!==",
      "<", ">", "<=", ">=", "+", "-", "*", "/", "%", "**", "&", "|", "^",
      ",", ")", "]", "}", "=", "+=", "-=", "*=", "/=", "%=", "=>",
    ]);
    if (next.type === "punct" && contPunct.has(next.value)) return false;
    if (next.type === "keyword" && ["in", "instanceof", "else", "catch", "finally"].includes(next.value)) {
      return false;
    }
    return true;
  }

  // Scan an expression / statement range for nested function expressions or
  // arrow functions with block bodies and instrument them.
  function scanForNestedFunctions(startIdx, endIdx, inheritedName) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];

      // `function [name](params) { ... }`
      if (t.type === "keyword" && t.value === "function") {
        let k = i + 1;
        if (k <= endIdx && sig[k].value === "*") k++;
        let fnName = inheritedName || "<anonymous>";
        if (k <= endIdx && sig[k].type === "ident") {
          fnName = sig[k].value;
          k++;
        } else if (i >= 2 && sig[i - 1].value === "=" && sig[i - 2].type === "ident") {
          fnName = sig[i - 2].value;
        } else if (i >= 2 && sig[i - 1].value === ":" && (sig[i - 2].type === "ident" || sig[i - 2].type === "string")) {
          fnName = sig[i - 2].value.replace(/^['"]|['"]$/g, "");
        }
        if (k <= endIdx && sig[k].value === "(") {
          const rp = findMatching(k, "(", ")");
          if (rp + 1 <= endIdx && sig[rp + 1].value === "{") {
            const closeBrace = findMatching(rp + 1, "{", "}");
            instrumentFunction(fnName, k + 1, rp - 1, rp + 1, closeBrace);
            i = closeBrace + 1;
            continue;
          }
        }
      }

      // Arrow function with block body: `(params) => { ... }` or `x => { ... }`
      if (t.value === "=>" && i + 1 <= endIdx && sig[i + 1].value === "{") {
        const openBrace = i + 1;
        const closeBrace = findMatching(openBrace, "{", "}");
        let paramStart = i;
        let paramEnd = i - 1;
        let fnName = inheritedName || "<arrow>";
        if (i - 1 >= startIdx && sig[i - 1].value === ")") {
          // Find matching `(` backwards
          let depth = 0;
          let lp = i - 1;
          for (; lp >= startIdx; lp--) {
            if (sig[lp].value === ")") depth++;
            else if (sig[lp].value === "(") {
              depth--;
              if (depth === 0) break;
            }
          }
          paramStart = lp + 1;
          paramEnd = i - 2;
          if (lp >= 2 && sig[lp - 1].value === "=" && sig[lp - 2].type === "ident") {
            fnName = sig[lp - 2].value;
          }
        } else if (i - 1 >= startIdx && sig[i - 1].type === "ident") {
          paramStart = i - 1;
          paramEnd = i - 1;
          if (i >= 3 && sig[i - 2].value === "=" && sig[i - 3].type === "ident") {
            fnName = sig[i - 3].value;
          }
        }
        instrumentFunction(fnName, paramStart, paramEnd, openBrace, closeBrace);
        i = closeBrace + 1;
        continue;
      }

      // Class methods: `class Foo { method(a, b) { ... } }`
      if (t.type === "keyword" && t.value === "class") {
        let k = i + 1;
        while (k <= endIdx && sig[k].value !== "{") k++;
        if (k <= endIdx && sig[k].value === "{") {
          const classEnd = findMatching(k, "{", "}");
          instrumentClassBody(k + 1, classEnd - 1);
          i = classEnd + 1;
          continue;
        }
      }

      i++;
    }
  }

  function instrumentClassBody(startIdx, endIdx) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];
      if (t.value === ";" || (t.type === "keyword" && (t.value === "static" || t.value === "async"))) {
        i++;
        continue;
      }
      if (t.type === "ident" && i + 1 <= endIdx && sig[i + 1].value === "(") {
        const fnName = t.value;
        const lp = i + 1;
        const rp = findMatching(lp, "(", ")");
        if (rp + 1 <= endIdx && sig[rp + 1].value === "{") {
          const closeBrace = findMatching(rp + 1, "{", "}");
          instrumentFunction(fnName, lp + 1, rp - 1, rp + 1, closeBrace);
          i = closeBrace + 1;
          continue;
        }
      }
      i++;
    }
  }

  function instrumentFunction(fnName, paramStart, paramEnd, openBraceIdx, closeBraceIdx) {
    const scopeVars = new Set();
    if (paramStart <= paramEnd) {
      extractBindings(paramStart, paramEnd, scopeVars);
    }
    collectBlockVars(openBraceIdx, closeBraceIdx, scopeVars);

    const openBrace = sig[openBraceIdx];
    const closeBrace = sig[closeBraceIdx];
    insertAt(openBrace.end, `__lc_enter(${JSON.stringify(fnName)});try{`);
    instrumentStatements(openBraceIdx + 1, closeBraceIdx - 1, fnName, scopeVars);
    insertAt(closeBrace.start, `}finally{__lc_exit();}`);
  }

  function instrumentBlockOrStmt(startIdx, endIdx, fnName, parentVars, wrapIfSingle) {
    const first = sig[startIdx];
    if (!first) return;
    if (first.value === "{") {
      const closeBrace = findMatching(startIdx, "{", "}");
      const blockVars = new Set(parentVars);
      collectBlockVars(startIdx, closeBrace, blockVars);
      instrumentStatements(startIdx + 1, closeBrace - 1, fnName, blockVars);
      return;
    }
    if (wrapIfSingle) {
      insertAt(first.start, `{${makeStepCall(first.line, fnName, parentVars)};`);
      // Still instrument nested control flow / functions inside the single statement
      instrumentSingleStatementInner(startIdx, endIdx, fnName, parentVars);
      insertAt(sig[endIdx].end, `}`);
    } else {
      insertAt(first.start, `${makeStepCall(first.line, fnName, parentVars)};`);
      instrumentSingleStatementInner(startIdx, endIdx, fnName, parentVars);
    }
  }

  function instrumentSingleStatementInner(startIdx, endIdx, fnName, scopeVars) {
    const t = sig[startIdx];
    if (!t) return;

    if (t.type === "keyword" && t.value === "if") {
      const lp = startIdx + 1;
      if (lp <= endIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        const thenStart = rp + 1;
        const thenEnd = findStatementEnd(thenStart, endIdx);
        instrumentBlockOrStmt(thenStart, thenEnd, fnName, scopeVars, true);
        if (thenEnd + 1 <= endIdx && sig[thenEnd + 1].value === "else") {
          const elseStart = thenEnd + 2;
          const elseEnd = findStatementEnd(elseStart, endIdx);
          instrumentBlockOrStmt(elseStart, elseEnd, fnName, scopeVars, true);
        }
      }
      return;
    }

    if (t.type === "keyword" && t.value === "for") {
      let lp = startIdx + 1;
      if (lp <= endIdx && sig[lp].value === "await") lp++;
      if (lp <= endIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        const loopVars = new Set(scopeVars);
        // Extract loop variable(s) from `for (let i = 0; ...)` or `for (const x of ...)`
        if (
          lp + 1 < rp &&
          sig[lp + 1].type === "keyword" &&
          (sig[lp + 1].value === "let" || sig[lp + 1].value === "const" || sig[lp + 1].value === "var")
        ) {
          extractVarDeclBindings(lp + 1, rp - 1, loopVars);
        }

        // Check if C-style for(init; cond; update) by locating top-level `;` inside `(...)`
        const semis = [];
        let p = 0, b = 0, c = 0;
        for (let k = lp + 1; k < rp; k++) {
          const v = sig[k].value;
          if (v === "(") p++;
          else if (v === ")") p--;
          else if (v === "[") b++;
          else if (v === "]") b--;
          else if (v === "{") c++;
          else if (v === "}") c--;
          else if (v === ";" && p === 0 && b === 0 && c === 0) semis.push(k);
        }

        if (semis.length === 2) {
          const semi1 = semis[0];
          const semi2 = semis[1];
          const stepExpr = makeStepCall(t.line, fnName, loopVars);
          if (semi2 === semi1 + 1) {
            // Empty condition: for (init; ; update)
            insertAt(sig[semi1].end, `(${stepExpr},true)`);
          } else {
            insertAt(sig[semi1].end, `(${stepExpr},(`);
            insertAt(sig[semi2].start, `))`);
          }
        }

        const bodyStart = rp + 1;
        const bodyEnd = findStatementEnd(bodyStart, endIdx);
        if (semis.length !== 2 && sig[bodyStart].value === "{") {
          // for..of / for..in: step on loop header line at top of each iteration
          insertAt(sig[bodyStart].end, `${makeStepCall(t.line, fnName, loopVars)};`);
        }
        instrumentBlockOrStmt(bodyStart, bodyEnd, fnName, loopVars, true);
      }
      return;
    }

    if (t.type === "keyword" && t.value === "while") {
      const lp = startIdx + 1;
      if (lp <= endIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        const stepExpr = makeStepCall(t.line, fnName, scopeVars);
        insertAt(sig[lp].end, `(${stepExpr},(`);
        insertAt(sig[rp].start, `))`);
        const bodyStart = rp + 1;
        const bodyEnd = findStatementEnd(bodyStart, endIdx);
        instrumentBlockOrStmt(bodyStart, bodyEnd, fnName, scopeVars, true);
      }
      return;
    }

    if (t.type === "keyword" && t.value === "do") {
      const bodyStart = startIdx + 1;
      const bodyEnd = findStatementEnd(bodyStart, endIdx);
      instrumentBlockOrStmt(bodyStart, bodyEnd, fnName, scopeVars, true);
      const wIdx = bodyEnd + 1;
      if (wIdx <= endIdx && sig[wIdx].value === "while" && wIdx + 1 <= endIdx && sig[wIdx + 1].value === "(") {
        const lp = wIdx + 1;
        const rp = findMatching(lp, "(", ")");
        const stepExpr = makeStepCall(sig[wIdx].line, fnName, scopeVars);
        insertAt(sig[lp].end, `(${stepExpr},(`);
        insertAt(sig[rp].start, `))`);
      }
      return;
    }

    if (t.type === "keyword" && t.value === "try") {
      const tryOpen = startIdx + 1;
      if (tryOpen <= endIdx && sig[tryOpen].value === "{") {
        const tryClose = findMatching(tryOpen, "{", "}");
        instrumentBlockOrStmt(tryOpen, tryClose, fnName, scopeVars, false);
        let cur = tryClose + 1;
        if (cur <= endIdx && sig[cur].value === "catch") {
          const catchVars = new Set(scopeVars);
          cur++;
          if (cur <= endIdx && sig[cur].value === "(") {
            const rp = findMatching(cur, "(", ")");
            extractBindings(cur + 1, rp - 1, catchVars);
            cur = rp + 1;
          }
          if (cur <= endIdx && sig[cur].value === "{") {
            const catchClose = findMatching(cur, "{", "}");
            instrumentBlockOrStmt(cur, catchClose, fnName, catchVars, false);
            cur = catchClose + 1;
          }
        }
        if (cur <= endIdx && sig[cur].value === "finally") {
          cur++;
          if (cur <= endIdx && sig[cur].value === "{") {
            const finClose = findMatching(cur, "{", "}");
            instrumentBlockOrStmt(cur, finClose, fnName, scopeVars, false);
          }
        }
      }
      return;
    }

    if (t.type === "keyword" && t.value === "switch") {
      const lp = startIdx + 1;
      if (lp <= endIdx && sig[lp].value === "(") {
        const rp = findMatching(lp, "(", ")");
        const swOpen = rp + 1;
        if (swOpen <= endIdx && sig[swOpen].value === "{") {
          const swClose = findMatching(swOpen, "{", "}");
          const swVars = new Set(scopeVars);
          collectBlockVars(swOpen, swClose, swVars);
          instrumentSwitchBody(swOpen + 1, swClose - 1, fnName, swVars);
        }
      }
      return;
    }

    // Check for nested functions inside expression / var declaration
    scanForNestedFunctions(startIdx, endIdx, fnName);
  }

  function instrumentSwitchBody(startIdx, endIdx, fnName, scopeVars) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];
      if (t.type === "keyword" && (t.value === "case" || t.value === "default")) {
        // Advance past `:`
        while (i <= endIdx && sig[i].value !== ":") i++;
        i++;
        continue;
      }
      const stmtEnd = findStatementEnd(i, endIdx);
      if (sig[i].value !== ";") {
        insertAt(sig[i].start, `${makeStepCall(sig[i].line, fnName, scopeVars)};`);
        instrumentSingleStatementInner(i, stmtEnd, fnName, scopeVars);
      }
      i = stmtEnd + 1;
    }
  }

  function instrumentStatements(startIdx, endIdx, fnName, scopeVars) {
    let i = startIdx;
    while (i <= endIdx) {
      const t = sig[i];
      if (!t) break;
      if (t.value === ";") {
        i++;
        continue;
      }
      // Nested function declaration: instrument its body, don't emit a step before it
      if (
        (t.type === "keyword" && t.value === "function") ||
        (t.type === "keyword" && t.value === "async" && i + 1 <= endIdx && sig[i + 1].value === "function")
      ) {
        const stmtEnd = findStatementEnd(i, endIdx);
        scanForNestedFunctions(i, stmtEnd, fnName);
        i = stmtEnd + 1;
        continue;
      }

      const stmtEnd = findStatementEnd(i, endIdx);

      // For `for (...)` we already step in the loop header/condition, AND for
      // `while` / `do` we step in the condition. Don't double-step before `for`/`while`
      // unless it's a normal statement.
      const isLoopWithHeaderStep =
        t.type === "keyword" && (t.value === "for" || t.value === "while");

      if (!isLoopWithHeaderStep && t.value !== "{") {
        insertAt(t.start, `${makeStepCall(t.line, fnName, scopeVars)};`);
      }

      if (t.value === "{") {
        instrumentBlockOrStmt(i, stmtEnd, fnName, scopeVars, false);
      } else {
        instrumentSingleStatementInner(i, stmtEnd, fnName, scopeVars);
      }
      i = stmtEnd + 1;
    }
  }

  // Top-level scan: instrument all top-level functions, arrow functions, and classes.
  scanForNestedFunctions(0, sig.length - 1, "<top>");

  // Apply edits in reverse offset order (preserving insertion order for same offset)
  edits.sort((a, b) => (b.pos !== a.pos ? b.pos - a.pos : b.order - a.order));
  let out = normalized;
  for (const e of edits) {
    out = out.slice(0, e.pos) + e.text + out.slice(e.pos);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Debugger Core (works identically in Node.js and Browser Web Workers)
// ---------------------------------------------------------------------------

class AbortSessionError extends Error {
  constructor() {
    super("Debug session aborted");
    this.name = "AbortSessionError";
  }
}

function formatConsoleArg(arg) {
  if (typeof arg === "string") return arg;
  if (arg === null) return "null";
  if (arg === undefined) return "undefined";
  try {
    return JSON.stringify(summarizeValue(arg));
  } catch {
    return String(arg);
  }
}

export class JsLeetCodeDebugger {
  /**
   * @param {{ emit: (payload: object) => void, readCommand: () => string | null }} transport
   */
  constructor(transport) {
    this.transport = transport;
    this.breakpoints = new Set();
    this.mode = "continue"; // 'continue' | 'stepOver' | 'stepInto' | 'stepOut'
    this.targetDepth = 0;
    this.callDepth = 0;
    this.stdoutChunks = [];
    this.daemonQuitting = false;
    this.pendingStart = null;
  }

  emit(payload) {
    this.transport.emit(payload);
  }

  _getStdout() {
    return this.stdoutChunks.join("");
  }

  _enter(_fnName) {
    this.callDepth++;
  }

  _exit() {
    this.callDepth = Math.max(0, this.callDepth - 1);
  }

  _shouldPause(line) {
    if (this.breakpoints.has(line)) return true;
    if (this.mode === "stepInto") return true;
    if (this.mode === "stepOver" && this.callDepth <= this.targetDepth) return true;
    if (this.mode === "stepOut" && this.callDepth <= this.targetDepth) return true;
    return false;
  }

  _step(line, fnName, getLocals, evalFn) {
    if (!this._shouldPause(line)) return;

    let rawLocals = {};
    try {
      rawLocals = getLocals() || {};
    } catch {
      rawLocals = {};
    }
    const locals = {};
    for (const [k, v] of Object.entries(rawLocals)) {
      locals[k] = summarizeValue(v);
    }

    this.emit({
      event: "stopped",
      line,
      function: fnName,
      locals,
      stdout: this._getStdout(),
    });

    // Synchronous command loop while paused on this statement
    while (true) {
      const raw = this.transport.readCommand();
      if (raw === null) {
        this.daemonQuitting = true;
        throw new AbortSessionError();
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;

      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (e) {
        this.emit({ event: "error", message: `Invalid JSON: ${e.message}` });
        continue;
      }

      const cmd = msg.cmd;
      if (cmd === "continue") {
        this.mode = "continue";
        return;
      } else if (cmd === "stepOver") {
        this.mode = "stepOver";
        this.targetDepth = this.callDepth;
        return;
      } else if (cmd === "stepInto") {
        this.mode = "stepInto";
        return;
      } else if (cmd === "stepOut") {
        this.mode = "stepOut";
        this.targetDepth = this.callDepth - 1;
        return;
      } else if (cmd === "eval") {
        const expr = msg.expr || "";
        try {
          const val = evalFn(expr);
          this.emit({
            event: "evalResult",
            result: summarizeValue(val),
          });
        } catch (e) {
          this.emit({
            event: "evalResult",
            error: `${e.name || "Error"}: ${e.message || String(e)}`,
          });
        }
      } else if (cmd === "quit") {
        this.daemonQuitting = true;
        throw new AbortSessionError();
      } else if (cmd === "start") {
        this.pendingStart = msg;
        throw new AbortSessionError();
      } else {
        this.emit({
          event: "error",
          message: `Unknown command while paused: ${cmd}`,
        });
      }
    }
  }

  runSession(req) {
    const meta = parseMetaData(req.metaData);
    const code = req.code || "";
    const testCase = req.testCase ?? "";
    const bpList = Array.isArray(req.breakpoints) ? req.breakpoints : [];

    this.breakpoints = new Set(
      bpList.filter((bp) => Number.isInteger(bp) && bp >= 1)
    );
    this.mode = "continue";
    this.targetDepth = 0;
    this.callDepth = 0;
    this.stdoutChunks = [];

    const instrumented = instrumentJs(code);
    const harness = generateHarness(meta, instrumented, testCase);

    let factory;
    try {
      factory = new Function(
        "ListNode",
        "TreeNode",
        "console",
        "__lc_enter",
        "__lc_exit",
        "__lc_step",
        harness.source
      );
    } catch (e) {
      this.emit({
        event: "exited",
        returnValue: null,
        stdout: "",
        error: `${e.name || "SyntaxError"}: ${e.message || String(e)}`,
      });
      return;
    }

    const fakeConsole = {
      log: (...args) => {
        this.stdoutChunks.push(args.map(formatConsoleArg).join(" ") + "\n");
      },
      info: (...args) => {
        this.stdoutChunks.push(args.map(formatConsoleArg).join(" ") + "\n");
      },
      warn: (...args) => {
        this.stdoutChunks.push(args.map(formatConsoleArg).join(" ") + "\n");
      },
      error: (...args) => {
        this.stdoutChunks.push(args.map(formatConsoleArg).join(" ") + "\n");
      },
    };

    const lcEnter = (fnName) => this._enter(fnName);
    const lcExit = () => this._exit();
    const lcStep = (line, fnName, getLocals, evalFn) =>
      this._step(line, fnName, getLocals, evalFn);

    let returnValue = null;
    let errorStr = null;
    let aborted = false;

    try {
      const entryFn = factory(
        ListNode,
        TreeNode,
        fakeConsole,
        lcEnter,
        lcExit,
        lcStep
      );
      const args = deserializeArgs(meta, testCase);
      const rawRes = entryFn(...args);
      returnValue = serializeReturn(meta, args, rawRes);
    } catch (e) {
      if (e instanceof AbortSessionError) {
        aborted = true;
      } else {
        errorStr = e && e.stack ? String(e.stack) : `${e}`;
      }
    }

    if (!aborted || this.pendingStart === null) {
      this.emit({
        event: "exited",
        returnValue,
        stdout: this._getStdout(),
        error: errorStr,
      });
    }
  }

  runLoop() {
    this.emit({ event: "ready" });
    while (!this.daemonQuitting) {
      let msg;
      if (this.pendingStart !== null) {
        msg = this.pendingStart;
        this.pendingStart = null;
      } else {
        const raw = this.transport.readCommand();
        if (raw === null) break;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          msg = JSON.parse(trimmed);
        } catch (e) {
          this.emit({ event: "error", message: `Invalid JSON: ${e.message}` });
          continue;
        }
      }

      const cmd = msg.cmd;
      if (cmd === "start") {
        try {
          this.runSession(msg);
        } catch (e) {
          this.emit({
            event: "exited",
            returnValue: null,
            stdout: this._getStdout(),
            error: `${e.name || "Error"}: ${e.message || String(e)}`,
          });
        }
      } else if (cmd === "quit") {
        break;
      } else {
        this.emit({ event: "error", message: `Unknown command: ${cmd}` });
      }
    }
  }
}

/**
 * Browser Web Worker transport using SharedArrayBuffer + Atomics.wait.
 * Layout of `sab`:
 *   Int32Array[0]: state (0 = waiting for cmd, 1 = cmd ready, -1 = EOF)
 *   Int32Array[1]: byte length of UTF-8 JSON command in bytes [8..]
 */
export function createWorkerTransport(sab, postFn = (m) => self.postMessage(m)) {
  const ctrl = new Int32Array(sab, 0, 2);
  const data = new Uint8Array(sab, 8);
  const decoder = new TextDecoder();
  return {
    emit(payload) {
      postFn(payload);
    },
    readCommand() {
      while (Atomics.load(ctrl, 0) === 0) {
        Atomics.wait(ctrl, 0, 0);
      }
      const state = Atomics.load(ctrl, 0);
      if (state < 0) return null;
      const len = Atomics.load(ctrl, 1);
      // Copy out of SharedArrayBuffer before TextDecoder (SAB view not allowed directly)
      const copy = new Uint8Array(len);
      copy.set(data.subarray(0, len));
      Atomics.store(ctrl, 0, 0);
      Atomics.notify(ctrl, 0, 1);
      return decoder.decode(copy);
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Node.js Synchronous Stdin/Stdout CLI Daemon Entrypoint
// ---------------------------------------------------------------------------

async function runNodeDaemon() {
  const fs = await import("node:fs");
  const CHUNK = Buffer.allocUnsafe(4096);
  let leftover = "";
  let eof = false;

  const transport = {
    emit(payload) {
      process.stdout.write(JSON.stringify(payload) + "\n");
    },
    readCommand() {
      while (true) {
        const nlIdx = leftover.indexOf("\n");
        if (nlIdx !== -1) {
          const line = leftover.slice(0, nlIdx);
          leftover = leftover.slice(nlIdx + 1);
          return line;
        }
        if (eof) {
          if (leftover.length > 0) {
            const line = leftover;
            leftover = "";
            return line;
          }
          return null;
        }
        let n = 0;
        try {
          n = fs.readSync(0, CHUNK, 0, CHUNK.length, null);
        } catch (err) {
          if (err && err.code === "EAGAIN") {
            // Busy-wait briefly if stdin is non-blocking
            continue;
          }
          eof = true;
          continue;
        }
        if (n === 0) {
          eof = true;
          continue;
        }
        leftover += CHUNK.toString("utf8", 0, n);
      }
    },
  };

  const dbg = new JsLeetCodeDebugger(transport);
  dbg.runLoop();
}

// Only run CLI daemon if executed directly under Node.js
const isDirectNodeRun =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isDirectNodeRun) {
  runNodeDaemon();
}
