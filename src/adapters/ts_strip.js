// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Line-preserving TypeScript type stripper for LeetCode solutions (zero dependencies, MV3 CSP-safe).
// Preserves exact 1-to-1 line numbers by replacing stripped syntax with spaces/newlines only.

function blankPreservingNewlines(str) {
  return str.replace(/[^\n]/g, " ");
}

/** Blank-aware next/prev significant token: skips ws, comments AND tokens
 * already blanked in `out` (stripped TS syntax). */
function nextSigNB(tokens, out, idx) {
  let j = idx;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.type === "ws" || t.type === "comment") {
      j++;
      continue;
    }
    if (out[j].trim() === "" && out[j].length === t.text.length && t.text.trim() !== "") {
      j++;
      continue;
    }
    return j;
  }
  return j;
}

function prevSigNB(tokens, out, idx) {
  let j = idx;
  while (j >= 0) {
    const t = tokens[j];
    if (t.type === "ws" || t.type === "comment") {
      j--;
      continue;
    }
    if (out[j].trim() === "" && out[j].length === t.text.length && t.text.trim() !== "") {
      j--;
      continue;
    }
    return j;
  }
  return j;
}

/**
 * Rewrite the token span [fromIdx, toIdx) with new text, re-flowing the text
 * across the same physical lines with the same per-line widths (line numbers,
 * line lengths and newlines preserved). `tailText` (optional) is appended
 * right after the reflowed region (it must fit into the remaining width of
 * the last line). Returns true when everything fit, false otherwise (the
 * span is left untouched in that case... note: the caller must not have
 * partially written).
 */
function rewriteSpanAcrossLines(tokens, out, fromIdx, toIdx, text, tailText) {
  // 1. Physical line widths of the span.
  const spanToks = [];
  for (let k = fromIdx; k < toIdx; k++) spanToks.push(k);
  if (!spanToks.length) return false;
  const lineChars = [];
  let cur = 0;
  for (const k of spanToks) {
    const parts = tokens[k].text.split("\n");
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) {
        lineChars.push(cur);
        cur = 0;
      }
      cur += parts[p].length;
    }
  }
  lineChars.push(cur);
  const numLines = lineChars.length;

  // 2. Candidate texts, roomiest first.
  const variants = [];
  const spaced = text;
  const compact = text.replace(/\s+/g, (m) => (m.includes("\n") ? m : m.length > 1 ? " " : m));
  variants.push(spaced, compact);
  if (tailText) {
    variants.push(spaced + tailText, compact + tailText);
  }

  // 3. Pack words greedily into lines.
  const tryPack = (full) => {
    // Split into breakable words (breaks after , ; { } ( ) and spaces).
    const words = [];
    let w = "";
    for (const c of full) {
      w += c;
      if (c === "," || c === ";" || c === "{" || c === "}" || c === "(" || c === ")" || c === " ") {
        words.push(w);
        w = "";
      }
    }
    if (w) words.push(w);
    const target = [];
    let li = 0;
    let curLine = "";
    for (const word of words) {
      const rest = lineChars[li] - curLine.length;
      if (word.length > rest) {
        if (li + 1 < numLines && word.length <= lineChars[li + 1]) {
          target.push(curLine);
          li++;
          curLine = "";
        } else if (word.length <= rest) {
          // ok
        } else {
          // word longer than a whole line: fail
          let maxLine = Math.max(...lineChars);
          if (word.length > maxLine) return null;
          // try to split the word at safe chars
          let piece = "";
          for (const c of word) {
            piece += c;
            if (piece.length >= lineChars[li] - curLine.length) {
              curLine += piece;
              piece = "";
              if (curLine.length >= lineChars[li]) {
                target.push(curLine);
                curLine = "";
                li++;
                if (li >= numLines) return null;
              }
            }
          }
          if (piece) {
            curLine += piece;
            if (curLine.length > lineChars[li]) return null;
          }
          continue;
        }
      }
      curLine += word;
      if (curLine.length > lineChars[li]) return null;
    }
    target.push(curLine);
    while (target.length < numLines) target.push("");
    if (target.length > numLines) return null;
    return target;
  };

  for (const cand of variants) {
    const packed = tryPack(cand);
    if (!packed) continue;
    // Verify all content is present: total packed length (minus padding) must
    // equal cand length.
    const totalUsed = packed.slice(0, numLines).reduce((a, l) => a + l.length, 0);
    const totalAvail = lineChars.reduce((a, w) => a + w, 0);
    // Reconstruct what writing produces: each line keeps its width; content
    // shorter than width is space-padded, so the JS text gains interior
    // spaces only at line ends. But a line break inside the original text is
    // preserved at its position — our packed content uses the SAME number of
    // lines, inserting breaks at word boundaries. That changes where the
    // newlines sit, but since every newline in the output stays within the
    // span's original newline positions... they do not: we write line-by-line
    // into tokens that contain the original newlines. Tokens with "\n" must
    // keep their "\n" at the same absolute offset. Our packing must
    // therefore place the same number of newline characters per token.
    // Simplest correct approach: compute absolute char offsets of every
    // newline in the span, and require the packed text to have a space (or
    // the same char) at those offsets? Too strict. Instead: rebuild the span
    // as lines, then re-emit tokens by walking the packed lines with the
    // original token/newline layout: a newline always falls at the END of a
    // physical line, so as long as we keep one output line per input line
    // and the same widths, the newlines stay exactly at the line ends —
    // which is where they already are. Writing back is then trivial.
    let li = 0;
    let pos = 0;
    for (const k of spanToks) {
      const text0 = tokens[k].text;
      let outText = "";
      const parts = text0.split("\n");
      for (let p = 0; p < parts.length; p++) {
        if (p > 0) {
          li++;
          pos = 0;
          outText += "\n";
        }
        const width = parts[p].length;
        const piece = (packed[li] || "").slice(pos, pos + width);
        outText += piece.padEnd(width);
        pos += width;
      }
      out[k] = outText;
    }
    // Content check: nothing beyond the last line's width may be lost.
    const contentLen = cand.length;
    const capacity = lineChars.reduce((a, w) => a + w, 0);
    if (contentLen > capacity) return false;
    return true;
  }
  return false;
}

/**
 * Re-flow `enum Name { ... }` (token span [exportIdx..close]) into JS object
 * code with the same physical line structure. Computes candidate target texts
 * (numeric enums get both forward values and, where room allows, the reverse
 * string mapping; string enums become a plain object) and packs them into the
 * original line widths. Returns true on success, false when no variant fits
 * (caller falls back to per-member injection).
 */
function rewriteEnumSpan(tokens, out, exportIdx, idxOfEnum, nameTok, open, close, members, blankPreservingNewlines) {
  // 1. Collect the physical line structure of the span.
  const first = exportIdx !== -1 ? exportIdx : idxOfEnum;
  const spanToks = [];
  for (let k = first; k <= close; k++) spanToks.push(k);
  const lineChars = []; // width available per physical line inside the span
  let cur = 0;
  for (const k of spanToks) {
    const text = tokens[k].text;
    const parts = text.split("\n");
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) {
        lineChars.push(cur);
        cur = 0;
      }
      cur += parts[p].length;
    }
  }
  lineChars.push(cur);
  const numLines = lineChars.length;

  // 2. Compute member list (name -> valueExpr).
  let autoIdx = 0;
  const entries = members.map((m) => {
    const name = tokens[m.nameIdx].text;
    let valueExpr;
    if (m.initStart === -1) valueExpr = String(autoIdx);
    else valueExpr = tokens.slice(m.initStart, m.initEnd).map((x) => x.text).join("").trim();
    let value;
    let raw;
    if (/^-?\d+$/.test(valueExpr)) {
      value = parseInt(valueExpr, 10);
      raw = String(value);
      autoIdx = value + 1;
    } else {
      value = valueExpr;
      raw = /^["'].*["']$/.test(valueExpr) ? valueExpr : JSON.stringify(valueExpr);
      autoIdx++;
    }
    return { name, value, raw, isNum: typeof value === "number" };
  });
  const enumName = tokens[nameTok].text;
  const isNumeric = entries.every((e) => e.isNum);

  // 3. Candidate renderers: (suffix, spacing, reverse) -> text
  const render = (suffix, spacing, reverse) => {
    const sep = spacing ? ", " : ",";
    const assign = spacing ? ": " : ":";
    let body;
    if (isNumeric && reverse) {
      const fwd = entries.map((e) => `${e.name}${assign}${e.value}`).join(sep);
      const rev = entries.map((e) => `${JSON.stringify(e.name)}${assign}${JSON.stringify(e.name)}`).join(sep);
      body = `${fwd}${sep}${rev}`;
    } else {
      body = entries.map((e) => `${e.name}${assign}${e.raw}`).join(sep);
    }
    const head = `var ${enumName}${spacing ? " = " : "="}`;
    return `${head}{${spacing ? " " : ""}${body}${spacing ? " " : ""}}${suffix}`;
  };

  const candidates = [];
  for (const suffix of [";", ""]) {
    for (const spacing of [true, false]) {
      for (const reverse of isNumeric ? [true, false] : [false]) {
        candidates.push(render(suffix, spacing, reverse));
      }
    }
  }

  // 4. Try packing each candidate into the line structure: greedy fill.
  const tryPack = (text) => {
    const lines = text.split("\n"); // candidate logical lines? We pack chars.
    // Greedy: fill each target line to its width with words from the text.
    // Tokenize the candidate into "words" (split at safe break points: after
    // `,`, `{`, `}`, `;`, and spaces are flexible).
    const words = [];
    let w = "";
    for (let ci = 0; ci < text.length; ci++) {
      const c = text[ci];
      w += c;
      if (c === "," || c === "{" || c === "}" || c === ";") {
        words.push(w);
        w = "";
      }
    }
    if (w) words.push(w);
    const target = [];
    let li = 0;
    let remaining = lineChars[0];
    let curLine = "";
    for (const word of words) {
      if (word.length > remaining) {
        // Try to break inside the word? Not safe generally. Give up if the
        // word cannot fit on a fresh line either.
        if (curLine.length > 0 && lineChars[li] - curLine.length > 0 && word.length <= lineChars[li] - curLine.length) {
          // continue same line
        } else if (li + 1 < numLines && word.length <= lineChars[li + 1]) {
          target.push(curLine);
          li++;
          curLine = "";
          remaining = lineChars[li];
        } else if (word.length <= lineChars[li] - curLine.length) {
          // fits in the rest of this line (no break needed)
        } else {
          return null;
        }
      }
      curLine += word;
      remaining = lineChars[li] - curLine.length;
      if (remaining < 0) return null;
    }
    target.push(curLine);
    while (target.length < numLines) target.push("");
    if (target.length > numLines) return null;
    return target;
  };

  for (const cand of candidates) {
    const packed = tryPack(cand);
    if (packed) {
      // Write packed lines back over the span: walk tokens, fill line by line.
      let li = 0;
      let pos = 0; // chars of current packed line consumed
      for (const k of spanToks) {
        const text = tokens[k].text;
        let outText = "";
        const parts = text.split("\n");
        for (let p = 0; p < parts.length; p++) {
          if (p > 0) {
            li++;
            pos = 0;
            outText += "\n";
          }
          const width = parts[p].length;
          const avail = lineChars[li] - pos;
          const take = Math.min(width, avail);
          const piece = (packed[li] || "").slice(pos, pos + take);
          outText += piece.padEnd(width);
          pos += width;
        }
        out[k] = outText;
      }
      // Any trailing packed content beyond what fit must have failed; the
      // packing guarantees it fits if pos reached the end. Verify:
      const total = packed.reduce((a, l) => a + l.length, 0);
      if (total < cand.length) return false; // content lost: reject
      return true;
    }
  }
  return false;
}

/**
 * Walk backwards from an `extends`/`implements`/`,` inside a class header to
 * decide whether the clause belongs to a `class` declaration (vs e.g. an
 * object spread or expression). Skips identifier chains and `<...>` generics.
 */
function inClassHeaderFrom(tokens, idx) {
  let k = idx;
  while (k >= 0) {
    const t = tokens[k];
    if (t.type === "ws" || t.type === "comment") {
      k--;
      continue;
    }
    if (t.text === "class") return true;
    if (t.text === ">" || t.text === ">>") {
      // skip a generic list backwards
      let depth = 0;
      while (k >= 0) {
        const tk = tokens[k];
        if (tk.text === ">" || tk.text === ">>") depth += tk.text === ">>" ? 2 : 1;
        else if (tk.text === "<") {
          depth--;
          if (depth === 0) {
            k--;
            break;
          }
        }
        k--;
      }
      continue;
    }
    if (t.type === "id") {
      k--;
      continue;
    }
    return false;
  }
  return false;
}

/** Tokenize TypeScript source into strings, comments, identifiers, numbers, and punctuation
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

  // Track brace context so we know when `:` is a type annotation vs ternary/object literal
  const stack = []; // entries: { kind: 'params' | 'paren' | 'brace' | 'class' | 'object' | 'enum' }

  // ---------------------------------------------------------------------------
  // Class-body state (for the innermost enclosing class body).
  // fields: [{ nameIdx, modifiers: string[], hasInit }]
  // ctorIdx: token index of the constructor's `(` or -1
  // ---------------------------------------------------------------------------
  const classStack = [];

  /** Is this token a TS parameter-property / field modifier in a class body? */
  const isMemberModifier = (tok) =>
    tok.type === "id" && ["public", "private", "protected", "readonly", "override", "abstract", "static", "declare", "accessor"].includes(tok.text);

  /** True when prev significant token starts a statement/expression (not a member list). */
  const atStatementStart = (tokens, i) => {
    const p = prevSig(tokens, i - 1);
    if (p < 0) return true;
    const t = tokens[p].text;
    return [";", "{", "}", ","].includes(t) || t === "=>" || t === ":" || tokens[p].type === undefined;
  };

  /**
   * Determine whether `(` at tokens[i] opens a constructor parameter list and
   * return { openParen, closeParen, bodyOpen } indices (significant-token indexes).
   */
  function findConstructor(tokens, i) {
    // tokens[i] === '('; walk to matching ')', then expect '{'
    let depth = 0;
    for (let k = i; k < tokens.length; k++) {
      if (tokens[k].text === "(") depth++;
      else if (tokens[k].text === ")") {
        depth--;
        if (depth === 0) {
          const bodyOpen = nextSig(tokens, k + 1);
          if (bodyOpen < tokens.length && tokens[bodyOpen].text === "{") {
            return { closeParen: k, bodyOpen };
          }
          return null;
        }
      } else if (tokens[k].text === ";" || tokens[k].text === "}") {
        return null;
      }
    }
    return null;
  }

  /** Strip `name: Type` / `name?: Type` / `name!: Type` starting at colonIdx. Returns idx after type. */
  function stripParamAnnotation(colonIdx, stopOps) {
    const end = consumeTypeExpr(tokens, colonIdx + 1, stopOps);
    blank(colonIdx, end);
    return end;
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") continue;

    const curClass = classStack.length ? classStack[classStack.length - 1] : null;
    const inClassBody = stack.length > 0 && stack[stack.length - 1].kind === "class";

    // -----------------------------------------------------------------------
    // Strip `interface Name [extends X] { ... }` (with optional preceding export)
    // -----------------------------------------------------------------------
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
          // Also blank a preceding `export` so no dangling keyword remains.
          const p2 = prevSig(tokens, i - 1);
          const startIdx = p2 >= 0 && tokens[p2].text === "export" ? p2 : i;
          blank(startIdx, j);
          i = j - 1;
          continue;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Strip `type Foo = ...;` / `export type Foo = ...;`
    // -----------------------------------------------------------------------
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
        const startIdx = p >= 0 && tokens[p].text === "export" ? p : i;
        blank(startIdx, endIncl);
        i = endIncl - 1;
        continue;
      }
    }

    // -----------------------------------------------------------------------
    // `enum` / `const enum` -> JS object literal (numeric w/ reverse mapping,
    // or plain object for string enums), same line count.
    // `declare enum` / ambient `declare` blocks are blanked entirely.
    // -----------------------------------------------------------------------
    if (t.type === "id" && (t.text === "enum" || t.text === "declare")) {
      let idx = i;
      let isDeclare = false;
      let exportIdx = -1;
      const p = prevSig(tokens, i - 1);
      if (t.text === "enum" && p >= 0 && tokens[p].text === "const") {
        // `const enum` -> blank the `const`
        blank(p, p + 1);
      }
      if (t.text === "declare") {
        isDeclare = true;
        const n = nextSig(tokens, i + 1);
        if (n < tokens.length && tokens[n].text === "enum") {
          idx = n;
        }
      }
      if (tokens[idx].text === "enum") {
        const pp = prevSig(tokens, idx - 1);
        if (pp >= 0 && tokens[pp].text === "export") exportIdx = pp;
        const nameTok = nextSig(tokens, idx + 1);
        const open = nextSig(tokens, nameTok + 1);
        if (
          nameTok < tokens.length &&
          tokens[nameTok].type === "id" &&
          open < tokens.length &&
          tokens[open].text === "{"
        ) {
          // Collect members: NAME [= expr] , ...
          const members = [];
          let k = open + 1;
          let pending = null;
          let depth = 0;
          for (; k < tokens.length; k++) {
            const tk = tokens[k];
            if (tk.type === "ws" || tk.type === "comment") continue;
            if (depth > 0) {
              if (tk.text === "{" || tk.text === "(" || tk.text === "[") depth++;
              else if (tk.text === "}" || tk.text === ")" || tk.text === "]") depth--;
              continue;
            }
            if (tk.text === "}") break;
            if (tk.type === "id" || tk.type === "str") {
              pending = k;
            } else if (tk.text === "=") {
              // member initializer: consume until , or } at depth 0
              let d = 0;
              let e = k + 1;
              for (; e < tokens.length; e++) {
                const te = tokens[e];
                if (te.type === "ws" || te.type === "comment") continue;
                if (d === 0 && (te.text === "," || te.text === "}")) break;
                if (te.text === "{" || te.text === "(" || te.text === "[") d++;
                else if (te.text === "}" || te.text === ")" || te.text === "]") d--;
              }
              members.push({ nameIdx: pending, initStart: k + 1, initEnd: e, eqIdx: k });
              pending = null;
              k = e - 1;
              continue;
            } else if (tk.text === ",") {
              if (pending != null) members.push({ nameIdx: pending, initStart: -1, initEnd: -1, eqIdx: -1 });
              pending = null;
            }
          }
          if (pending != null) members.push({ nameIdx: pending, initStart: -1, initEnd: -1, eqIdx: -1 });

          const close = k; // token index of '}'
          if (isDeclare) {
            // Ambient enum: erase entirely.
            blank(exportIdx, close + 1);
          } else {
            // Rewrite `enum Name { ... }` into `var Name = { ... }` by
            // re-flowing the enum's own characters: the target text is spread
            // over the physical lines the enum already occupies (each line
            // keeps its original width, so line numbers and line lengths are
            // preserved). Variants from roomiest to tightest: with/without a
            // trailing `;`, spaced/compact, with/without the numeric reverse
            // mapping. If nothing fits (pathological dense code), fall back to
            // per-member whitespace injection.
            const res = rewriteEnumSpan(tokens, out, exportIdx, idx, nameTok, open, close, members, blankPreservingNewlines);
            if (!res) {
              // Fallback: header rewrite + per-member injection (best effort).
              out[idx] = "var ";
              out[nameTok] = `${tokens[nameTok].text} =`;
              let autoIdx = 0;
              for (const m of members) {
                let valueExpr;
                if (m.initStart === -1) valueExpr = String(autoIdx);
                else valueExpr = tokens.slice(m.initStart, m.initEnd).map((x) => x.text).join("").trim();
                if (/^-?\d+$/.test(valueExpr)) autoIdx = parseInt(valueExpr, 10) + 1;
                else autoIdx++;
                if (m.initStart !== -1) {
                  out[m.eqIdx] = ":";
                } else {
                  const commaIdx = nextSig(tokens, m.nameIdx + 1);
                  if (commaIdx >= tokens.length || tokens[commaIdx].text !== ",") continue;
                  const name = tokens[m.nameIdx].text;
                  const injection = `: ${valueExpr}`;
                  const wsFrom = m.nameIdx + 1;
                  const wsTo = commaIdx;
                  const width = tokens.slice(wsFrom, wsTo).reduce((a, x) => a + x.text.length, 0);
                  if (width >= injection.length) {
                    let pos = 0;
                    for (let x = wsFrom; x < wsTo; x++) {
                      const len = tokens[x].text.length;
                      let piece = injection.slice(pos, pos + len).padEnd(len);
                      if (tokens[x].text.includes("\n")) piece = piece.replace(/[^\n]/g, " ");
                      out[x] = piece;
                      pos += len;
                    }
                  } else {
                    const compact = `"${name}":${valueExpr}`;
                    if (compact.length <= name.length + width) {
                      out[m.nameIdx] = compact.padEnd(name.length + width);
                      for (let x = wsFrom; x < wsTo; x++) out[x] = blankPreservingNewlines(tokens[x].text);
                    }
                  }
                }
              }
            }
          }
          i = close - 1;
          continue;
        }
      }
      if (isDeclare) {
        // `declare` before something else (const/let/function/module/namespace):
        // blank just the `declare` keyword — the rest is valid-ish JS or is
        // handled by other rules (e.g. `declare const x: number;` -> `const x;`
        // which is still invalid, so blank the whole statement).
        if (p >= 0 && tokens[p].text === "export") blank(p, p + 1);
        blank(i, i + 1);
        // Blank the whole declaration up to `;` or newline (declarations have
        // no body; `declare module`/`namespace` have braces).
        const n1 = nextSig(tokens, i + 1);
        if (n1 < tokens.length && (tokens[n1].text === "module" || tokens[n1].text === "namespace")) {
          let j = i + 1;
          while (j < tokens.length && tokens[j].text !== "{") j++;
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
        } else {
          let j = i + 1;
          while (j < tokens.length && tokens[j].text !== ";" && !tokens[j].text.includes("\n")) j++;
          const endIncl = j < tokens.length && tokens[j].text === ";" ? j + 1 : j;
          blank(i, endIncl);
          i = endIncl - 1;
        }
        continue;
      }
    }

    // -----------------------------------------------------------------------
    // Strip `extends Base<T>` / `implements A, B<T>` in class headers, and
    // `abstract` on classes. The class-body `{` stays.
    // -----------------------------------------------------------------------
    if (t.type === "id" && (t.text === "implements" || t.text === "extends" || t.text === "abstract")) {
      const p = prevSig(tokens, i - 1);
      const isClassKw = (tok) => tok && tok.type === "id" && tok.text === "class";
      const prevIsClass = p >= 0 && isClassKw(tokens[p]);
      const prevIsAbstract = p >= 0 && tokens[p].text === "abstract";
      // `abstract class` / `export abstract class`: blank just `abstract`.
      if (t.text === "abstract") {
        const n1 = nextSig(tokens, i + 1);
        const followedByClass = n1 < tokens.length && tokens[n1].text === "class";
        if (prevIsClass || followedByClass) {
          blank(i, i + 1);
          continue;
        }
      }
      // `extends`/`implements` only when directly after `class [Name]` (possibly
      // via `abstract`); otherwise it's `class X extends Y` handled below or an
      // ordinary identifier.
      const inClassHeader =
        prevIsClass ||
        prevIsAbstract ||
        (p >= 0 && tokens[p].type === "id" && !["extends", "implements"].includes(tokens[p].text) &&
          p >= 1 && (() => { const p2 = prevSig(tokens, p - 1); return p2 >= 0 && tokens[p2].text === "class"; })()) ||
        (p >= 0 && ["implements", "extends", ","].includes(tokens[p].text) && inClassHeaderFrom(tokens, p));
      if ((t.text === "implements" || t.text === "extends") && inClassHeader) {
        // Find the clause extent up to `{` at angle depth 0.
        let j = i + 1;
        let angle = 0;
        let end = j;
        for (; j < tokens.length; j++) {
          const tj = tokens[j];
          if (tj.type === "ws" || tj.type === "comment") continue;
          if (tj.text === "<") angle++;
          else if (tj.text === ">") angle = Math.max(0, angle - 1);
          else if (tj.text === ">>") angle = Math.max(0, angle - 2);
          else if (angle === 0 && tj.text === "{") {
            end = j;
            break;
          }
        }
        if (end > i) {
          if (t.text === "extends") {
            // `extends <Base>` is valid JS when Base is a plain expression —
            // keep it (a subclass's super() needs a real base anyway). Blank
            // only the type-argument list after the base, `Base<T>`.
            const base = nextSig(tokens, i + 1);
            if (base < end && tokens[base].type === "id") {
              const genStart = nextSig(tokens, base + 1);
              if (genStart < end && tokens[genStart].text === "<") {
                blank(genStart, end);
              }
            }
            i = end - 1;
            continue;
          }
          // implements: interfaces do not exist at runtime; blank the clause.
          blank(i, end);
          i = end - 1;
          continue;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Track `(`: decide whether it's a function parameter list
    // -----------------------------------------------------------------------
    if (t.text === "(") {
      const p = prevSig(tokens, i - 1);
      const p2 = p >= 0 ? prevSig(tokens, p - 1) : -1;
      const p3 = p2 >= 0 ? prevSig(tokens, p2 - 1) : -1;
      // A blanked generic list looks like whitespace; treat `name<...>(` as
      // `name(` by skipping backwards over `<...>` spans from `p`.
      const skipBlankedGeneric = (idx) => {
        // If tokens[idx] is `>` (or a blanked `>`), walk back to its `<`.
        // Blanked tokens are ws in `out` but original text in `tokens`; use a
        // marker set of blanked ranges instead: simplest is to check whether
        // the token text is ws but was part of a generic. We recorded nothing,
        // so instead: if prev sig text is '>' handle `name<T>(`; if it's an id
        // and the token before IT is a blanked '<...>' (all ws in out between),
        // skip it.
        let j = idx;
        while (j >= 0) {
          const tj = tokens[j];
          if (tj.type === "ws" || tj.type === "comment") {
            j--;
            continue;
          }
          // Blanked generic: out[j] is spaces but tokens[j] is '>'
          const blankedAngle = tj.text === ">" && out[j].trim() === "" && out[j].length === tj.text.length;
          if (blankedAngle) {
            // walk back to matching '<'
            let depth = 0;
            while (j >= 0) {
              const t2 = tokens[j];
              if (t2.text === ">" || t2.text === ">>") depth += t2.text === ">>" ? 2 : 1;
              else if (t2.text === "<") {
                depth--;
                if (depth === 0) {
                  j--;
                  break;
                }
              }
              j--;
            }
            continue;
          }
          return j;
        }
        return j;
      };
      const pEff = skipBlankedGeneric(p >= 0 ? p : -1);
      const pEff2 = pEff >= 0 ? prevSig(tokens, pEff - 1) : -1;
      const pEff3 = pEff2 >= 0 ? prevSig(tokens, pEff2 - 1) : -1;
      // Class-body `{` detection must also work when the class header
      // (`implements ...` / generics / extends clause) was already blanked:
      // the sig before `{` is then whitespace over an id/`)`/`>`.
      const prevLooksBlankedHeader = (() => {
        // Check whether the raw token text before `{` is non-ws but out[] is
        // all spaces (i.e. we blanked a class header there).
        if (p < 0) return false;
        return tokens[p].text !== undefined && tokens[p].type !== "ws" && out[p].trim() === "";
      })();
      let isParams = false;
      if (pEff >= 0 && tokens[pEff].text === "function") isParams = true;
      else if (pEff >= 0 && tokens[pEff].type === "id" && pEff2 >= 0 && tokens[pEff2].text === "function") isParams = true;
      else if (pEff >= 0 && tokens[pEff].type === "id" && stack.length > 0 && stack[stack.length - 1].kind === "class") isParams = true;
      else if (pEff >= 0 && tokens[pEff].text === ">" && pEff2 >= 0 && tokens[pEff2].type === "id" && stack.length > 0 && stack[stack.length - 1].kind === "class") isParams = true;
      else if (p >= 0 && tokens[p].type === "id" && inClassBody) isParams = true;
      else if (p >= 0 && tokens[p].type === "id" && p2 >= 0 && ["get", "set"].includes(tokens[p2].text) && inClassBody) isParams = true;
      else if (p >= 0 && p2 >= 0 && tokens[p2].text === "function") isParams = true;
      else if (p >= 0 && prevLooksBlankedHeader && inClassBody) isParams = true;
      else if (
        pEff >= 0 && tokens[pEff].type === "id" && pEff2 >= 0 && tokens[pEff2].type === "id" &&
        pEff3 >= 0 && tokens[pEff3].text === "function"
      ) {
        isParams = true;
      } else {
        // Check if matching `)` is followed by `=>` or `: <type> =>`
        let depth = 0;
        for (let k = i; k < tokens.length; k++) {
          if (tokens[k].text === "(") depth++;
          else if (tokens[k].text === ")") {
            depth--;
            if (depth === 0) {
              const after = nextSig(tokens, k + 1);
              if (after < tokens.length && (tokens[after].text === "=>" || (tokens[after].text === ":" && !isTernaryColon(tokens, out, after)))) {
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

    // -----------------------------------------------------------------------
    // `)` — if closing a param list followed by `: Type`, strip the return type.
    // Also handle class-method bodies after stripped return types.
    // -----------------------------------------------------------------------
    if (t.text === ")") {
      const top = stack.pop();
      if (top && top.kind === "params") {
        const after = nextSig(tokens, i + 1);
        if (after < tokens.length && tokens[after].text === ":") {
          // `): Type {` -> handle plain and function types (fn types keep
          // their inner `=>` and stop before the arrow body's `=>`/`{`).
          const end = consumeReturnType(tokens, after + 1);
          // Overload signature: `function f(x: T): R;` (no body) — the whole
          // declaration must go, otherwise a dangling `;` after the params is
          // a JS syntax error. Detect: after the stripped type there is `;`
          // and the sig was introduced by `function`.
          if (end < tokens.length && tokens[end].text === ";") {
            const afterSemi = nextSig(tokens, end + 1);
            const nextIsSemiOrFn =
              afterSemi < tokens.length &&
              (tokens[afterSemi].text === ";" ||
                (tokens[afterSemi].type === "id" && tokens[afterSemi].text === "function"));
            const isFnSig = (() => {
              for (let k = i; k >= 0; k--) {
                if (tokens[k].text === "function") return true;
                if (tokens[k].text === "{" || tokens[k].text === "}") break;
              }
              return false;
            })();
            if (isFnSig && nextIsSemiOrFn) {
              // Blank from the `function` keyword through the `;`.
              let fnIdx = -1;
              for (let k = i; k >= 0; k--) {
                if (tokens[k].text === "function") {
                  fnIdx = k;
                  break;
                }
                if (tokens[k].text === "{" || tokens[k].text === "}") break;
              }
              const start = fnIdx >= 1 && tokens[prevSig(tokens, fnIdx - 1)]?.text === "export" ? prevSig(tokens, fnIdx - 1) : fnIdx;
              blank(start, end + 1);
              i = end; // loop i++ lands past the `;`
              continue;
            }
          }
          blank(after, end);
          i = end - 1;
          continue;
        }
      }
      continue;
    }

    // -----------------------------------------------------------------------
    // `{` / `}` tracking; class bodies push kind 'class' (even with a stripped
    // generics/extends header, the prev significant token is still identifiable).
    // -----------------------------------------------------------------------
    if (t.text === "{") {
      const p = prevSig(tokens, i - 1);
      const p2 = p >= 0 ? prevSig(tokens, p - 1) : -1;
      // Blanked class-header detection: raw token is a word but out[] is spaces.
      const pBlankedHeader =
        p >= 0 && tokens[p].type !== "ws" && out[p].trim() === "" && out[p].length === tokens[p].text.length;
      let kind = "brace";
      if (p >= 0 && tokens[p].type === "id" && p2 >= 0 && tokens[p2].text === "class") {
        kind = "class";
      } else if (p >= 0 && tokens[p].type === "id" && p2 >= 0 && tokens[p2].text === "extends") {
        // `class B extends P {` with the base kept for super() support.
        kind = "class";
      } else if (p >= 0 && pBlankedHeader) {
        // `class X implements Y {` / `class X extends B<T> {` with the header
        // blanked: walk back over the blanked run (skipping interleaved ws)
        // to the last real token, then to the name before it.
        let q = p;
        while (q >= 0) {
          const tq = tokens[q];
          if (tq.type === "ws" || tq.type === "comment") {
            q--;
            continue;
          }
          if (out[q].trim() === "" && out[q].length === tq.text.length) {
            q--;
            continue;
          }
          break;
        }
        if (q >= 0 && tokens[q].type === "id") {
          const nameBefore = prevSig(tokens, q - 1);
          if (nameBefore >= 0 && (tokens[nameBefore].text === "class" || tokens[nameBefore].text === "extends")) {
            kind = "class";
          }
        } else if (q >= 0 && tokens[q].text === ">") {
          // generic args were blanked; find the class keyword before `<`
          let depth = 0;
          let r = q;
          for (; r >= 0; r--) {
            if (tokens[r].text === ">" || tokens[r].text === ">>") depth += tokens[r].text === ">>" ? 2 : 1;
            else if (tokens[r].text === "<") {
              depth--;
              if (depth === 0) break;
            }
          }
          const before = prevSig(tokens, r - 1);
          if (before >= 0 && tokens[before].text === "class") kind = "class";
        }
      } else if (p >= 0 && tokens[p].text === ">") {
        // class Foo<T> { / class Foo extends Base<T> {
        let q = p2;
        if (q >= 0 && tokens[q].type === "id") {
          const q2 = prevSig(tokens, q - 1);
          if (q2 >= 0 && (tokens[q2].text === "class" || tokens[q2].text === "implements" || tokens[q2].text === "extends")) {
            kind = "class";
          } else if (q2 >= 0 && tokens[q2].text === ">" ) {
            // skip generic args list to find `class`
            let depth = 0;
            let r = q2;
            for (; r >= 0; r--) {
              if (tokens[r].text === ">") depth++;
              else if (tokens[r].text === "<") {
                depth--;
                if (depth === 0) break;
              }
            }
            const before = prevSig(tokens, r - 1);
            if (before >= 0 && tokens[before].text === "class") kind = "class";
          }
        }
      } else if (p >= 0 && ["=", "(", ",", ":", "return", "=>", "?"].includes(tokens[p].text)) {
        kind = "object";
      } else if (p >= 0 && tokens[p].text === ")" && stack.length > 0 && stack[stack.length - 1].kind === "params") {
        kind = "brace";
      } else if (p >= 0 && tokens[p].text === "enum") {
        kind = "brace"; // enum body is handled separately (rewritten above); treat as plain
      }
      stack.push({ kind });
      if (kind === "class") {
        classStack.push({ fields: [], headerEnd: i });
      }
      continue;
    }
    if (t.text === "}") {
      stack.pop();
      if (curClass && classStack.length && !stack.slice().reverse().some((f) => f.kind === "class")) {
        classStack.pop();
      }
      continue;
    }

    // -----------------------------------------------------------------------
    // Inside a class body: fields, methods, constructor parameter properties.
    // -----------------------------------------------------------------------
    if (inClassBody) {
      // Constructor parameter properties: when we see `constructor` followed by
      // `(`, scan its params for modifier-prefixed ones and plan injections.
      if (t.type === "id" && t.text === "constructor") {
        const open = nextSig(tokens, i + 1);
        if (open < tokens.length && tokens[open].text === "(") {
          const found = findConstructor(tokens, open);
          if (found) {
            // Scan params for parameter properties.
            const injections = []; // { name, isExpr }
            let k = open + 1;
            let depth = 0;
            let paramStart = k;
            const params = [];
            for (; k < tokens.length; k++) {
              const tk = tokens[k];
              if (tk.text === "(") depth++;
              else if (tk.text === ")") {
                if (depth === 0) break;
                depth--;
              } else if (depth === 0 && tk.text === ",") {
                params.push({ start: paramStart, end: k });
                paramStart = k + 1;
              }
            }
            params.push({ start: paramStart, end: k });
            for (const pr of params) {
              // First significant token of the param.
              let s = nextSigNB(tokens, out, pr.start);
              if (s >= pr.end) continue;
              if (isMemberModifier(tokens[s]) && tokens[s].text !== "static" && tokens[s].text !== "abstract") {
                // Parameter property: `private x: T` / `public readonly m: Map<..>`
                // The name is the first id after the modifier run.
                let n = nextSigNB(tokens, out, s + 1);
                while (n < pr.end && isMemberModifier(tokens[n])) n = nextSigNB(tokens, out, n + 1);
                if (n < pr.end && tokens[n].type === "id") {
                  injections.push({ name: tokens[n].text, nameIdx: n });
                }
              }
            }
            if (injections.length) {
              // Emit `this.name = name; ...` right after the body `{` (on the
              // same line, using the whitespace between `{` and the first body
              // token, extended by rewriting the first body token span).
              const bodyOpen = found.bodyOpen;
              // Strip parameter-property annotations/modifiers from the param list.
              for (const pr of params) {
                let s = nextSig(tokens, pr.start);
                if (s >= pr.end) continue;
                // blank leading modifiers
                while (s < pr.end && isMemberModifier(tokens[s])) {
                  blank(s, s + 1);
                  s = nextSigNB(tokens, out, s + 1);
                }
                // strip `: Type` annotation after the param name
                if (s < pr.end && tokens[s].type === "id") {
                  const colon = nextSig(tokens, s + 1);
                  if (colon < pr.end && tokens[colon].text === ":") {
                    // stop at `,` `)` or `=` (default value)
                    const end = consumeTypeExpr(tokens, colon + 1, new Set([",", ")", "="]));
                    blank(colon, end);
                  }
                }
              }
              // Build the target: `constructor(names) { [super(...);] assignments`
              // reflowed across the same physical lines (identical widths), so
              // line numbers and line lengths are preserved. The reflow region
              // spans from the `constructor` keyword to the first body token;
              // everything after it (the original body) is untouched.
              const assignText = injections.map((inj) => `this.${inj.name} = ${inj.name};`).join(" ");
              let firstTok = nextSig(tokens, bodyOpen + 1);
              // Detect leading `super(...);` (or `super(...)`) statement.
              let superText = "";
              let bodyContinue = firstTok;
              if (firstTok < tokens.length && tokens[firstTok].text === "super") {
                const openParen = nextSig(tokens, firstTok + 1);
                if (openParen < tokens.length && tokens[openParen].text === "(") {
                  let depth2 = 0;
                  let closeParen = -1;
                  for (let k2 = openParen; k2 < tokens.length; k2++) {
                    if (tokens[k2].text === "(") depth2++;
                    else if (tokens[k2].text === ")") {
                      depth2--;
                      if (depth2 === 0) {
                        closeParen = k2;
                        break;
                      }
                    }
                  }
                  if (closeParen !== -1) {
                    const semi = nextSig(tokens, closeParen + 1);
                    const upto = semi < tokens.length && tokens[semi].text === ";" ? semi : closeParen;
                    superText = tokens.slice(firstTok, upto + 1).map((x) => x.text).join("");
                    if (!superText.trimEnd().endsWith(";")) superText += ";";
                    bodyContinue = upto + 1;
                  }
                }
              }
              // Collect param names (post-strip) in order.
              const paramNames = [];
              for (const pr of params) {
                const s2 = nextSigNB(tokens, out, pr.start);
                if (s2 < pr.end && tokens[s2].type === "id") paramNames.push(tokens[s2].text);
              }
              const ctorName = "constructor";
              const head = `${ctorName}(${paramNames.join(",")}) {`;
              const prefix = superText ? `${head}${superText}` : head;
              const target = `${prefix}${assignText}`;
              const okReflow = rewriteSpanAcrossLines(
                tokens, out, i, bodyContinue,
                target,
                null
              );
              if (okReflow) {
                // Skip the main loop past the rewritten span so later rules
                // cannot re-process (and corrupt) the reflowed text.
                i = bodyContinue - 1;
                continue;
              }
              // If reflow failed (dense one-line ctor), fall back to leaving
              // the parameter properties unassigned (documented limitation).
            }
            continue;
          }
        }
      }

      // Method/field modifiers: blank them (`static` is valid JS on fields and
      // methods, so keep it; `readonly`/`private`/etc. blank).
      if (t.type === "id" && ["public", "private", "protected", "readonly", "override", "declare", "accessor"].includes(t.text)) {
        const n1 = nextSig(tokens, i + 1);
        if (n1 < tokens.length && (tokens[n1].type === "id" || tokens[n1].text === "[" || tokens[n1].text === "constructor")) {
          blank(i, i + 1);
          continue;
        }
      }

      // `abstract` method: `abstract m(): void;` -> blank whole signature.
      if (t.type === "id" && t.text === "abstract") {
        const n1 = nextSig(tokens, i + 1);
        if (n1 < tokens.length && tokens[n1].type === "id") {
          // Method without body: name ( params ) : Type ;
          let j = n1 + 1;
          while (j < tokens.length && tokens[j].text !== "(") j++;
          if (j < tokens.length && tokens[j].text === "(") {
            let depth = 0;
            let k = j;
            for (; k < tokens.length; k++) {
              if (tokens[k].text === "(") depth++;
              else if (tokens[k].text === ")") {
                depth--;
                if (depth === 0) break;
              }
            }
            const after = nextSig(tokens, k + 1);
            let end = k + 1;
            if (after < tokens.length && tokens[after].text === ":") {
              end = consumeTypeExpr(tokens, after + 1, new Set([";", "{"]));
            }
            const endIncl = end < tokens.length && tokens[end].text === ";" ? end + 1 : end;
            blank(i, endIncl);
            i = endIncl - 1;
            continue;
          }
        }
      }

      // Index signature `[key: string]: T` -> blank whole member.
      if (t.text === "[" && inClassBody) {
        const p = prevSig(tokens, i - 1);
        if (p < 0 || [";", "{", "}"].includes(tokens[p].text)) {
          // Find matching ] and check for `:` after.
          let depth = 0;
          let k = i;
          for (; k < tokens.length; k++) {
            if (tokens[k].text === "[") depth++;
            else if (tokens[k].text === "]") {
              depth--;
              if (depth === 0) break;
            }
          }
          const after = nextSig(tokens, k + 1);
          if (after < tokens.length && tokens[after].text === ":") {
            const end = consumeTypeExpr(tokens, after + 1, new Set([";", "}", "\n"]));
            const endIncl = end < tokens.length && (tokens[end].text === ";" ? end + 1 : end);
            blank(i, endIncl);
            i = endIncl - 1;
            continue;
          }
        }
      }

      // Class fields: `name: Type;` / `name: Type = init;` / `name?: T` / `name!: T`
      // / `name = init;` (no annotation). A field starts at a member position:
      // prev significant is `{`, `;`, `}`, or a (blanked) modifier keyword.
      if (t.type === "id") {
        const p = prevSig(tokens, i - 1);
        const atMemberStart =
          p < 0 || ["{", "}", ";"].includes(tokens[p].text) ||
          (p >= 0 && tokens[p].type === "id" && ["private", "public", "protected", "readonly", "static", "declare", "override", "abstract", "accessor"].includes(tokens[p].text));
        if (atMemberStart && t.text !== "constructor" && !isMemberModifier(t)) {
          const n1 = nextSig(tokens, i + 1);
          if (n1 < tokens.length && (tokens[n1].text === ":" || tokens[n1].text === "?" || tokens[n1].text === "!")) {
            // optional/definite marker
            let marker = n1;
            if (tokens[n1].text === "?" || tokens[n1].text === "!") {
              blank(n1, n1 + 1);
              marker = nextSig(tokens, n1 + 1);
            }
            if (marker < tokens.length && tokens[marker].text === ":") {
              // Type annotation; stop at `=`, `;`, `}` or newline (field type).
              const end = consumeTypeExpr(tokens, marker + 1, new Set(["=", ";", "}", "\n"]));
              blank(marker, end);
              i = end - 1;
              continue;
            }
          }
        }
      }

      // `?` after method name in class: `m?(...)` — optional method.
      if (t.text === "?" && inClassBody) {
        const n1 = nextSig(tokens, i + 1);
        if (n1 < tokens.length && tokens[n1].text === "(") {
          blank(i, i + 1);
          continue;
        }
      }
      // `!` definite-assignment assertion in class body: `x!: T`.
      if (t.text === "!" && inClassBody) {
        const n1 = nextSig(tokens, i + 1);
        if (n1 < tokens.length && tokens[n1].text === ":") {
          blank(i, i + 1);
          continue;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Generic `<...>` after an identifier: only blank when it is truly a TS
    // type-argument list. Heuristics:
    //   - `function f<T>(`, `class C<T> {`, `new Map<K,V>(`  -> type args
    //   - `const id = <T>(x: T) => x`  (arrow generic; prev is `=`) -> type args
    //   - `a < b >> (c)` — next sig after the matching `>` must be `(` AND the
    //     contents must look like types (no top-level binary operators other
    //     than `,`), AND the token before `<` must not be part of a comparison
    //     chain (an id/num/`)`/`]` preceded by another `<`/`>` comparison, etc.).
    // -----------------------------------------------------------------------
    if (t.text === "<") {
      const p = prevSig(tokens, i - 1);
      const pIsId = p >= 0 && tokens[p].type === "id";
      const pIsEq = p >= 0 && ["=", "(", ",", "[", "return", "&&", "||", "??", "?", ":", "=>"].includes(tokens[p].text);
      // Arrow generic `const id = <T>(x: T) => x`: `<` directly follows `=`.
      if (pIsEq && !(pIsId)) {
        const end = matchAngleBrackets(tokens, i);
        if (end !== -1) {
          const after = nextSig(tokens, end);
          if (after < tokens.length && tokens[after].text === "(" && typeArgsLookLikeTypes(tokens, i, end)) {
            blank(i, end);
            i = end - 1;
            continue;
          }
        }
      }
      if (pIsId) {
        const end = matchAngleBrackets(tokens, i);
        if (end !== -1) {
          const after = nextSig(tokens, end);
          const afterTok = after < tokens.length ? tokens[after].text : "";
          // Verify the contents parse as a type list: no top-level `>>` `>=`
          // `<<` etc. that would indicate shift comparisons.
          const contentsOk = typeArgsLookLikeTypes(tokens, i, end);
          // Prev-context check: `a < b` where `a` is a value in an expression
          // position. Type args are preceded by declaration keywords / `new` /
          // `=` / `(`/`,`/`return`-free? Real discriminators:
          //   `const id = <T>(...)` prev is `=`
          //   `f<number>(x)` prev is id being called
          //   `a < b` prev id `a` at expression start after `=` too... so rely
          //   mostly on contents + following token.
          // prev token is the generic's host name; check the token before it.
          const declKeywords = ["function", "class", "interface", "type"];
          const pp0 = prevSig(tokens, p - 1);
          const prevIsDeclKeyword =
            declKeywords.includes(tokens[p].text) ||
            (pp0 >= 0 && declKeywords.includes(tokens[pp0].text));
          let typeLike = false;
          if (afterTok === "(" && contentsOk) {
            // Arrow generic: prev is `=` or `(` or `,` or `return`.
            const pp = prevSig(tokens, p - 1);
            const prevText = p >= 0 ? tokens[p].text : "";
            if (prevIsDeclKeyword) typeLike = true;
            else if (pp >= 0 && ["=", "(", ",", "[", "return", ":", "=>", "&&", "||", "?"].includes(tokens[pp].text)) {
              // `new Map<...>(`: pp is `new`? then prev is `Map`, pp `new`.
              typeLike = true;
            } else if (pp >= 0 && tokens[pp].text === "new") {
              typeLike = true;
            } else if (pp < 0) {
              typeLike = true;
            }
            // Method/constructor generics inside class bodies:
            if (!typeLike && stack.length > 0 && (stack[stack.length - 1].kind === "class" || stack[stack.length - 1].kind === "brace")) {
              typeLike = true;
            }
            // Expression statement starting with `<T>(...)` (generic arrow IIFE)
            if (!typeLike) {
              const q = prevSig(tokens, i - 1);
              if (q >= 0 && [";", "{", "}", ","].includes(tokens[q].text)) typeLike = true;
            }
          } else if ((afterTok === "{" || afterTok === "extends" || afterTok === "implements") && contentsOk) {
            typeLike = true;
          }
          if (typeLike) {
            blank(i, end);
            i = end - 1;
            continue;
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Strip parameter optional `?` and `: Type` inside parameter lists.
    // Ternary `:` cannot appear directly inside a parameter list except in
    // default-value expressions like `cb = cond ? a : b`, so track whether the
    // `:` follows a `?` at the same depth (ternary) — i.e. skip annotation
    // stripping while inside a conditional expression.
    // -----------------------------------------------------------------------
    if (stack.length > 0 && stack[stack.length - 1].kind === "params") {
      if (t.text === "?" && nextSig(tokens, i + 1) < tokens.length && [":", ",", ")"].includes(tokens[nextSig(tokens, i + 1)].text)) {
        blank(i, i + 1);
        continue;
      }
      if (t.text === ":") {
        // Skip if this `:` belongs to a ternary inside a default value:
        // a ternary `?` exists earlier at the same paren depth without its `:`.
        const p = prevSig(tokens, i - 1);
        if (p >= 0 && isTernaryColon(tokens, out, i)) {
          continue;
        }
        const end = consumeTypeExpr(tokens, i + 1, new Set([",", ")", "="]));
        blank(i, end);
        i = end - 1;
        continue;
      }
      // Also strip `?` before `)` or `=`... handled above.
    }

    // -----------------------------------------------------------------------
    // Strip variable type annotations: `const x: number[] = ...` and every
    // declarator of a chain: `let a: number = 1, b: string = "x";`
    // -----------------------------------------------------------------------
    if (t.type === "id" && ["const", "let", "var"].includes(t.text)) {
      let declIdx = nextSig(tokens, i + 1);
      let progressed = false;
      while (declIdx < tokens.length && tokens[declIdx].type === "id") {
        const colonIdx = nextSig(tokens, declIdx + 1);
        if (colonIdx < tokens.length && tokens[colonIdx].text === ":") {
          const end = consumeTypeExpr(tokens, colonIdx + 1, new Set(["=", ";", ",", ")", "of", "in", "\n"]));
          blank(colonIdx, end);
          i = Math.max(i, end - 1);
          progressed = true;
        }
        // Advance to the next declarator: scan for `,` at paren/brace depth 0
        // before `;` or newline.
        let k = nextSig(tokens, declIdx + 1);
        let depth2 = 0;
        let nextDecl = -1;
        for (; k < tokens.length; k++) {
          const tk = tokens[k];
          if (tk.type === "ws" || tk.type === "comment") {
            if (depth2 === 0 && tk.text.includes("\n")) break;
            continue;
          }
          if (tk.text === "(" || tk.text === "[" || tk.text === "{") depth2++;
          else if (tk.text === ")" || tk.text === "]" || tk.text === "}") {
            if (depth2 === 0) break;
            depth2--;
          } else if (depth2 === 0 && tk.text === ",") {
            nextDecl = nextSig(tokens, k + 1);
            break;
          } else if (depth2 === 0 && tk.text === "=") {
            // skip the initializer to the next depth-0 `,` or `;`
            let d3 = 0;
            let m = nextSig(tokens, k + 1);
            for (; m < tokens.length; m++) {
              const tm = tokens[m];
              if (tm.type === "ws" || tm.type === "comment") {
                if (d3 === 0 && tm.text.includes("\n")) break;
                continue;
              }
              if (tm.text === "(" || tm.text === "[" || tm.text === "{") d3++;
              else if (tm.text === ")" || tm.text === "]" || tm.text === "}") {
                if (d3 === 0) break;
                d3--;
              } else if (d3 === 0 && tm.text === ",") {
                nextDecl = nextSig(tokens, m + 1);
                break;
              } else if (d3 === 0 && tm.text === ";") break;
            }
            break;
          } else if (depth2 === 0 && tk.text === ";") break;
        }
        if (nextDecl === -1 || nextDecl >= tokens.length) break;
        declIdx = nextDecl;
      }
      if (progressed) {
        i = Math.max(i, (typeof end !== "undefined" ? end : i) - 1);
        continue;
      }
    }

    // -----------------------------------------------------------------------
    // Strip `as Type` / `as const` / `satisfies Type` assertions
    // -----------------------------------------------------------------------
    if (t.type === "id" && (t.text === "as" || t.text === "satisfies")) {
      const p = prevSig(tokens, i - 1);
      if (p >= 0 && (tokens[p].type === "id" || tokens[p].type === "num" || tokens[p].type === "str" || tokens[p].text === ")" || tokens[p].text === "]" || tokens[p].text === "}")) {
        const end = consumeTypeExpr(tokens, i + 1, new Set([";", ",", ")", "]", "}", "\n", "+", "-", "*", "/", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "&&", "||", "??"]));
        blank(i, end);
        i = end - 1;
        continue;
      }
    }

    // -----------------------------------------------------------------------
    // Strip non-null assertion `!` after identifier / `)` / `]`
    // -----------------------------------------------------------------------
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

/**
 * Heuristic: does the `<...>` span [openIdx, endIdx) contain tokens that look
 * like type arguments rather than shift/comparison expressions? Rejects
 * top-level binary operators (`>>`, `>=`, `<<`, `<`, arithmetic) other than `,`.
 */
function typeArgsLookLikeTypes(tokens, openIdx, endIdx) {
  let angle = 0;
  for (let k = openIdx + 1; k < endIdx; k++) {
    const t = tokens[k];
    if (t.type === "ws" || t.type === "comment") continue;
    if (t.text === "<") angle++;
    else if (t.text === ">") angle = Math.max(0, angle - 1);
    else if (t.text === ">>" || t.text === "<<") {
      if (angle === 0) return false;
    } else if (angle === 0) {
      if ([">=", "<=", "&&", "||", "+", "-", "*", "/", "==", "===", "!=", "!==", "??"].includes(t.text)) return false;
    }
  }
  return true;
}

/**
 * Consume a method/function return type starting just after `:` (startIdx is
 * the first token of the type). Handles plain types (stopping at a depth-0
 * `=>`, `{` or `;`) and function types `(params) => R` (recursively), so
 * `(): (x: number) => void => (x) => {}` ends the type before the arrow
 * body's `=>`. Returns the index of the token that terminates the type (the
 * body `{`, the terminating `=>`, or `;`).
 */
function consumeReturnType(tokens, startIdx) {
  let i = nextSig(tokens, startIdx);
  if (i >= tokens.length) return i;
  if (tokens[i].text === "(") {
    // Match the paren group.
    let depth = 0;
    let j = i;
    for (; j < tokens.length; j++) {
      if (tokens[j].text === "(") depth++;
      else if (tokens[j].text === ")") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    const after = nextSig(tokens, j);
    if (after < tokens.length && tokens[after].text === "=>") {
      // Function type: recurse on its return type.
      return consumeReturnType(tokens, after + 1);
    }
    // Parenthesized type like `(T | null)`: continue scanning as a simple type
    // from after the group (it may be followed by `=>` of the arrow body).
    return consumeReturnTypeSimple(tokens, after);
  }
  return consumeReturnTypeSimple(tokens, i);
}

/**
 * Simple-type scan: consume until a depth-0 `{`, `;` or `=>`.
 */
function consumeReturnTypeSimple(tokens, startIdx) {
  let paren = 0, brace = 0, bracket = 0, angle = 0;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "ws" || t.type === "comment") {
      i++;
      continue;
    }
    if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      if (t.text === "{" || t.text === ";" || t.text === "=>") break;
    }
    if (t.text === "(") paren++;
    else if (t.text === ")") {
      if (paren === 0) break;
      paren--;
    } else if (t.text === "{") brace++;
    else if (t.text === "}") {
      if (brace === 0) break;
      brace--;
    } else if (t.text === "[") bracket++;
    else if (t.text === "]") {
      if (bracket === 0) break;
      bracket--;
    } else if (t.text === "<") angle++;
    else if (t.text === ">") angle = Math.max(0, angle - 1);
    else if (t.text === ">>") angle = Math.max(0, angle - 2);
    i++;
  }
  return i;
}

/**
 * True when the `:` at tokens[idx] closes a conditional (ternary) expression:
 * scan backwards for an unmatched `?` at the same nesting depth before hitting
 * `,` `;` `{` `}` `(` (param boundary) or a `:` that would have closed it.
 */
function isTernaryColon(tokens, out, idx) {
  let paren = 0, bracket = 0, brace = 0, angle = 0;
  for (let k = idx - 1; k >= 0; k--) {
    const t = tokens[k];
    if (t.type === "ws" || t.type === "comment") continue;
    // A blanked token (spaces in out) was TS syntax already stripped — the
    // optional-marker `?` of `a?: T` is blanked before its `:` is visited, so
    // ignore blanked tokens here.
    const blanked = t.type !== "ws" && out[k].trim() === "" && out[k].length === t.text.length;
    if (blanked) continue;
    if (t.text === ")") paren++;
    else if (t.text === "(") {
      if (paren === 0) return false;
      paren--;
    } else if (t.text === "]") bracket++;
    else if (t.text === "[") {
      if (bracket === 0) return false;
      bracket--;
    } else if (t.text === "}") brace++;
    else if (t.text === "{") {
      if (brace === 0) return false;
      brace--;
    } else if (t.text === ">") angle++;
    else if (t.text === "<") angle = Math.max(0, angle - 1);
    else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      if (t.text === "?") return true;
      if ([",", ";", "=", "=>"].includes(t.text)) return false;
      // A parameter name directly before `:` (prev is an identifier that is
      // not part of a ternary condition) is not a ternary; identifiers are
      // ambiguous (`a ? b : c` has `b` before `:`), so keep scanning.
    }
  }
  return false;
}
