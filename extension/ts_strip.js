// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Line-preserving TypeScript type stripper for LeetCode solutions (zero dependencies, MV3 CSP-safe).
// Preserves exact 1-to-1 line numbers by replacing stripped syntax with spaces/newlines only.

function blankPreservingNewlines(str) {
  return str.replace(/[^\n]/g, " ");
}

/**
 * Tokenize TypeScript source into strings, comments, identifiers, numbers, and punctuation
 * so type stripping never corrupts string literals, template literals, or comments.
 */
function tokenize(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < n && /\s/.test(src[j])) j++;
      tokens.push({ type: "ws", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") j++;
      tokens.push({ type: "comment", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      let j = i + 2;
      while (j < n && !(src[j] === "*" && src[j + 1] === "/")) j++;
      j = Math.min(n, j + 2);
      tokens.push({ type: "comment", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // String literals (' or ")
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n && src[j] !== ch) {
        if (src[j] === "\\") j++;
        j++;
      }
      j = Math.min(n, j + 1);
      tokens.push({ type: "str", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Template literal (`...`)
    if (ch === "`") {
      let j = i + 1;
      let braceDepth = 0;
      while (j < n) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "`" && braceDepth === 0) {
          j++;
          break;
        }
        if (src[j] === "$" && src[j + 1] === "{") {
          braceDepth++;
          j += 2;
          continue;
        }
        if (src[j] === "}" && braceDepth > 0) {
          braceDepth--;
        }
        j++;
      }
      tokens.push({ type: "str", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      tokens.push({ type: "id", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB_.eE]/.test(src[j])) j++;
      tokens.push({ type: "num", text: src.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }

    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === ">>>" || three === "...") {
      tokens.push({ type: "op", text: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === "=>" || two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "&&" || two === "||" || two === "??" || two === "<<" || two === ">>" ||
      two === "++" || two === "--" || two === "+=" || two === "-=" || two === "*=" ||
      two === "/=" || two === "%=" || two === "**" || two === "?."
    ) {
      tokens.push({ type: "op", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }

    tokens.push({ type: "op", text: ch, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

function nextSig(tokens, idx) {
  let j = idx;
  while (j < tokens.length && (tokens[j].type === "ws" || tokens[j].type === "comment")) j++;
  return j;
}

function prevSig(tokens, idx) {
  let j = idx;
  while (j >= 0 && (tokens[j].type === "ws" || tokens[j].type === "comment")) j--;
  return j;
}

/**
 * Consume a balanced `<...>` generic argument/parameter list starting at tokens[idx] === '<'.
 * Returns the index after matching '>' if it looks like a TS generic, or -1 if it's a `<` comparison.
 */
function matchAngleBrackets(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].text !== "<") return -1;
  let depth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = idx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") continue;
    if (t.text === "(") parenDepth++;
    else if (t.text === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
    } else if (t.text === "{") braceDepth++;
    else if (t.text === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
    } else if (t.text === "[") bracketDepth++;
    else if (t.text === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
    } else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (t.text === "<") depth++;
      else if (t.text === ">") {
        depth--;
        if (depth === 0) return i + 1;
      } else if (t.text === ">>") {
        // Split closing `>>` in nested generics like Array<Array<number>>
        depth -= 2;
        if (depth <= 0) return i + 1;
      } else if (t.text === ";" || t.text === "&&" || t.text === "||" || t.text === "==" || t.text === "===" || t.text === "!=" || t.text === "!==") {
        return -1;
      }
    }
  }
  return -1;
}

/**
 * Consume a TypeScript type expression starting at tokens[start] until one of `stopOps` at depth 0.
 */
function consumeTypeExpr(tokens, start, stopOps) {
  let i = start;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") {
      if (t.text.includes("\n") && paren === 0 && brace === 0 && bracket === 0 && angle === 0 && stopOps.has("\n")) {
        // Check if previous significant token was a continuation (`|`, `&`, `,`, `=>`)
        const p = prevSig(tokens, i - 1);
        if (p >= start && !["|", "&", ",", "=>"].includes(tokens[p].text)) {
          break;
        }
      }
      i++;
      continue;
    }

    if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      if (stopOps.has(t.text)) break;
    }

    if (t.text === "(") paren++;
    else if (t.text === ")") {
      if (paren === 0) break;
      paren--;
    } else if (t.text === "{") {
      // If stopOps includes `{` (e.g. function return type before body `{`), stop at `{`
      // unless preceded by `:` or `|` or `&` or `<` or `=>` (inline object type).
      if (brace === 0 && paren === 0 && bracket === 0 && angle === 0 && stopOps.has("{")) {
        const p = prevSig(tokens, i - 1);
        if (p >= start && !["|", "&", "<", "=>", ","].includes(tokens[p].text)) {
          break;
        }
      }
      brace++;
    } else if (t.text === "}") {
      if (brace === 0) break;
      brace--;
    } else if (t.text === "[") bracket++;
    else if (t.text === "]") {
      if (bracket === 0) break;
      bracket--;
    } else if (t.text === "<") angle++;
    else if (t.text === ">") {
      if (angle > 0) angle--;
    } else if (t.text === ">>") {
      if (angle >= 2) angle -= 2;
      else angle = 0;
    }

    i++;
  }
  return i;
}

/**
 * Strip TypeScript types from LeetCode TS source while preserving exact line numbers.
 * @param {string} src
 * @returns {string}
 */
export function stripTypeScriptTypes(src) {
  const tokens = tokenize(src);
  const out = tokens.map((t) => t.text);
  const blank = (from, to) => {
    for (let k = from; k < to; k++) {
      out[k] = blankPreservingNewlines(tokens[k].text);
    }
  };

  // Track paren/brace context so we know when `:` is a type annotation vs ternary/object literal
  const stack = []; // entries: { kind: 'params' | 'paren' | 'brace' | 'class' | 'object' }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") continue;

    // 1. Strip `interface Name { ... }`
    if (t.type === "id" && t.text === "interface") {
      const p = prevSig(tokens, i - 1);
      if (p < 0 || [";", "{", "}"].includes(tokens[p].text) || tokens[p].text === "export" || tokens[p].text.includes("\n")) {
        let j = i + 1;
        while (j < tokens.length && tokens[j].text !== "{") j++;
        if (j < tokens.length && tokens[j].text === "{") {
          let depth = 0;
          while (j < tokens.length) {
            if (tokens[j].text === "{") depth++;
            else if (tokens[j].text === "}") {
              depth--;
              if (depth === 0) {
                j++;
                break;
              }
            }
            j++;
          }
          blank(i, j);
          i = j - 1;
          continue;
        }
      }
    }

    // 2. Strip `type Foo = ...;`
    if (t.type === "id" && t.text === "type") {
      const p = prevSig(tokens, i - 1);
      const n1 = nextSig(tokens, i + 1);
      const n2 = n1 < tokens.length ? nextSig(tokens, n1 + 1) : tokens.length;
      if (
        (p < 0 || [";", "{", "}"].includes(tokens[p].text) || tokens[p].text === "export") &&
        n1 < tokens.length &&
        tokens[n1].type === "id" &&
        n2 < tokens.length &&
        (tokens[n2].text === "=" || tokens[n2].text === "<")
      ) {
        const end = consumeTypeExpr(tokens, n2, new Set([";", "\n"]));
        const endIncl = end < tokens.length && tokens[end].text === ";" ? end + 1 : end;
        blank(i, endIncl);
        i = endIncl - 1;
        continue;
      }
    }

    // 3. Strip TS access modifiers & readonly inside classes/params
    if (t.type === "id" && ["public", "private", "protected", "readonly"].includes(t.text)) {
      const n1 = nextSig(tokens, i + 1);
      if (n1 < tokens.length && tokens[n1].type === "id") {
        blank(i, i + 1);
        continue;
      }
    }

    // 4. Track `function foo<T>(...)` / `class Foo<T>` / `new Map<K, V>()` / `Array<T>()` generics
    if (t.text === "<") {
      const p = prevSig(tokens, i - 1);
      if (p >= 0 && tokens[p].type === "id") {
        const end = matchAngleBrackets(tokens, i);
        if (end !== -1) {
          const after = nextSig(tokens, end);
          const afterTok = after < tokens.length ? tokens[after].text : "";
          // Generic before `(` or `{` (e.g. `new Map<number, number>()`, `function f<T>(...)`, `class C<T> {`)
          if (afterTok === "(" || afterTok === "{" || afterTok === "extends" || afterTok === "implements") {
            blank(i, end);
            i = end - 1;
            continue;
          }
        }
      }
    }

    // 5. Track `(`: decide whether it's a function parameter list
    if (t.text === "(") {
      const p = prevSig(tokens, i - 1);
      const p2 = p >= 0 ? prevSig(tokens, p - 1) : -1;
      let isParams = false;
      if (p >= 0 && tokens[p].text === "function") isParams = true;
      else if (p >= 0 && tokens[p].type === "id" && p2 >= 0 && tokens[p2].text === "function") isParams = true;
      else if (p >= 0 && tokens[p].type === "id" && stack.length > 0 && stack[stack.length - 1].kind === "class") isParams = true;
      else {
        // Check if matching `)` is followed by `=>` or `: <type> =>`
        let depth = 0;
        for (let k = i; k < tokens.length; k++) {
          if (tokens[k].text === "(") depth++;
          else if (tokens[k].text === ")") {
            depth--;
            if (depth === 0) {
              const after = nextSig(tokens, k + 1);
              if (after < tokens.length && (tokens[after].text === "=>" || tokens[after].text === ":")) {
                isParams = true;
              }
              break;
            }
          }
        }
      }
      stack.push({ kind: isParams ? "params" : "paren" });
      continue;
    }

    // 6. Track `)` — if closing a function param list and followed by `: ReturnType`, strip return type!
    if (t.text === ")") {
      const top = stack.pop();
      if (top && top.kind === "params") {
        const after = nextSig(tokens, i + 1);
        if (after < tokens.length && tokens[after].text === ":") {
          const end = consumeTypeExpr(tokens, after + 1, new Set(["{", "=>", ";"]));
          blank(after, end);
          i = end - 1;
          continue;
        }
      }
      continue;
    }

    // 7. Track `{` and `}`
    if (t.text === "{") {
      const p = prevSig(tokens, i - 1);
      const p2 = p >= 0 ? prevSig(tokens, p - 1) : -1;
      let kind = "brace";
      if (p >= 0 && tokens[p].type === "id" && p2 >= 0 && tokens[p2].text === "class") {
        kind = "class";
      } else if (p >= 0 && ["=", "(", ",", ":", "return", "=>", "?"].includes(tokens[p].text)) {
        kind = "object";
      }
      stack.push({ kind });
      continue;
    }
    if (t.text === "}") {
      stack.pop();
      continue;
    }

    // 8. Strip parameter optional `?` and `: Type` inside parameter lists: `(a?: number, b: TreeNode | null)`
    if (stack.length > 0 && stack[stack.length - 1].kind === "params") {
      if (t.text === "?" && nextSig(tokens, i + 1) < tokens.length && [":", ",", ")"].includes(tokens[nextSig(tokens, i + 1)].text)) {
        blank(i, i + 1);
        continue;
      }
      if (t.text === ":") {
        const end = consumeTypeExpr(tokens, i + 1, new Set([",", ")", "="]));
        blank(i, end);
        i = end - 1;
        continue;
      }
    }

    // 9. Strip variable / class-field type annotations: `const x: number[] = ...`, `let cur: ListNode | null = head;`
    if (t.type === "id" && ["const", "let", "var"].includes(t.text)) {
      const idIdx = nextSig(tokens, i + 1);
      if (idIdx < tokens.length && tokens[idIdx].type === "id") {
        const colonIdx = nextSig(tokens, idIdx + 1);
        if (colonIdx < tokens.length && tokens[colonIdx].text === ":") {
          const end = consumeTypeExpr(tokens, colonIdx + 1, new Set(["=", ";", ",", ")", "of", "in", "\n"]));
          blank(colonIdx, end);
          i = end - 1;
          continue;
        }
      }
    }

    // 10. Strip `as Type` assertions
    if (t.type === "id" && t.text === "as") {
      const p = prevSig(tokens, i - 1);
      if (p >= 0 && (tokens[p].type === "id" || tokens[p].type === "num" || tokens[p].type === "str" || tokens[p].text === ")" || tokens[p].text === "]")) {
        const end = consumeTypeExpr(tokens, i + 1, new Set([";", ",", ")", "]", "}", "\n", "+", "-", "*", "/", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "&&", "||", "??"]));
        blank(i, end);
        i = end - 1;
        continue;
      }
    }

    // 11. Strip non-null assertion `!` after identifier / `)` / `]` when followed by `.`, `[`, `(`, `,`, `;`, `)`
    if (t.text === "!") {
      const p = prevSig(tokens, i - 1);
      const n1 = nextSig(tokens, i + 1);
      if (
        p >= 0 &&
        (tokens[p].type === "id" || tokens[p].text === ")" || tokens[p].text === "]") &&
        n1 < tokens.length &&
        [".", "[", "(", ",", ";", ")", "]", "}", "+", "-", "*", "/", "==", "===", "!=", "!=="].includes(tokens[n1].text)
      ) {
        blank(i, i + 1);
        continue;
      }
    }
  }

  return out.join("");
}
