// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
/**
 * LeetCode JavaScript harness:
 * - ListNode / TreeNode definitions, deserializers, serializers
 * - summarizeValue matching the unified lc-debug JSON protocol
 * - metaData + testCase parsing and exact line-offset harness generation
 */

export class ListNode {
  constructor(val = 0, next = null) {
    this.val = val === undefined ? 0 : val;
    this.next = next === undefined ? null : next;
  }
}

export class TreeNode {
  constructor(val = 0, left = null, right = null) {
    this.val = val === undefined ? 0 : val;
    this.left = left === undefined ? null : left;
    this.right = right === undefined ? null : right;
  }
}

export function deserializeListNode(arr) {
  if (!arr || !arr.length) return null;
  const dummy = new ListNode(0);
  let cur = dummy;
  for (const x of arr) {
    cur.next = new ListNode(x);
    cur = cur.next;
  }
  return dummy.next;
}

export function serializeListNode(node, maxNodes = 1000) {
  const out = [];
  const seen = new Set();
  let cur = node;
  while (cur !== null && cur !== undefined && out.length < maxNodes) {
    if (seen.has(cur)) {
      out.push("<cycle>");
      break;
    }
    seen.add(cur);
    out.push(cur.val);
    cur = cur.next;
  }
  if (cur !== null && cur !== undefined && out.length >= maxNodes) {
    out.push("...");
  }
  return out;
}

export function deserializeTreeNode(arr) {
  if (!arr || !arr.length || arr[0] === null || arr[0] === undefined) {
    return null;
  }
  const root = new TreeNode(arr[0]);
  const q = [root];
  let head = 0;
  let i = 1;
  const n = arr.length;
  while (head < q.length && i < n) {
    const node = q[head++];
    if (i < n && arr[i] !== null && arr[i] !== undefined) {
      node.left = new TreeNode(arr[i]);
      q.push(node.left);
    }
    i++;
    if (i < n && arr[i] !== null && arr[i] !== undefined) {
      node.right = new TreeNode(arr[i]);
      q.push(node.right);
    }
    i++;
  }
  return root;
}

export function serializeTreeNode(root, maxNodes = 1000) {
  if (root === null || root === undefined) return [];
  const out = [];
  const q = [root];
  const seen = new Set();
  let head = 0;
  let count = 0;
  while (head < q.length && count < maxNodes) {
    const node = q[head++];
    if (node === null || node === undefined) {
      out.push(null);
    } else {
      if (seen.has(node)) {
        out.push("<cycle>");
        continue;
      }
      seen.add(node);
      out.push(node.val);
      count++;
      q.push(node.left ?? null);
      q.push(node.right ?? null);
    }
  }
  while (out.length > 0 && out[out.length - 1] === null) {
    out.pop();
  }
  return out;
}

export function deserializeValue(val, typeName) {
  const t = (typeName || "").trim();
  if (t === "ListNode") return deserializeListNode(val);
  if (t === "TreeNode") return deserializeTreeNode(val);
  if (t.endsWith("[]")) {
    const inner = t.slice(0, -2);
    if (
      (inner === "ListNode" || inner === "TreeNode" || inner.endsWith("[]")) &&
      Array.isArray(val)
    ) {
      return val.map((item) => deserializeValue(item, inner));
    }
    return val;
  }
  if (t.startsWith("list<") && t.endsWith(">")) {
    const inner = t.slice(5, -1);
    if (Array.isArray(val)) {
      return val.map((item) => deserializeValue(item, inner));
    }
  }
  return val;
}

export function serializeValue(val, typeName) {
  const t = (typeName || "").trim();
  if (t === "ListNode" || val instanceof ListNode) {
    return serializeListNode(val);
  }
  if (t === "TreeNode" || val instanceof TreeNode) {
    return serializeTreeNode(val);
  }
  if (t.endsWith("[]") && Array.isArray(val)) {
    const inner = t.slice(0, -2);
    return val.map((item) => serializeValue(item, inner));
  }
  if (t.startsWith("list<") && t.endsWith(">") && Array.isArray(val)) {
    const inner = t.slice(5, -1);
    return val.map((item) => serializeValue(item, inner));
  }
  if (val === undefined) return null;
  return val;
}

export function parseMetaData(metaData) {
  if (typeof metaData === "string") return JSON.parse(metaData);
  if (metaData && typeof metaData === "object") return metaData;
  throw new TypeError("metaData must be a JSON string or object");
}

export function parseTestCaseLines(testCase) {
  if (Array.isArray(testCase)) {
    return testCase.map((x) => String(x).trim()).filter((x) => x !== "");
  }
  if (typeof testCase === "string") {
    return testCase
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x !== "");
  }
  throw new TypeError(`Unsupported testCase type: ${typeof testCase}`);
}

export function deserializeArgs(meta, testCase) {
  const params = meta.params || [];
  const rawLines = parseTestCaseLines(testCase);
  if (rawLines.length < params.length) {
    throw new Error(
      `Expected ${params.length} test-case lines, got ${rawLines.length}`
    );
  }
  return params.map((param, i) => {
    const parsed = JSON.parse(rawLines[i]);
    return deserializeValue(parsed, param.type || "");
  });
}

export function serializeReturn(meta, args, rawResult) {
  const retType = (meta.return && meta.return.type) || "";
  if (retType === "void") {
    const outSpec = meta.output || {};
    if (Object.prototype.hasOwnProperty.call(outSpec, "paramindex")) {
      const idx = outSpec.paramindex;
      const params = meta.params || [];
      return serializeValue(args[idx], (params[idx] && params[idx].type) || "");
    }
    return null;
  }
  return serializeValue(rawResult, retType);
}

/**
 * Safely convert any JS value into a JSON-serializable summary matching
 * the unified Python/C++/JS lc-debug protocol.
 */
export function summarizeValue(
  val,
  depth = 0,
  maxDepth = 3,
  maxItems = 32,
  seen = null
) {
  if (val === null || val === undefined) return val === undefined ? null : null;
  const t = typeof val;
  if (t === "boolean") return val;
  if (t === "number") {
    if (Number.isNaN(val)) return "NaN";
    if (!Number.isFinite(val)) return val > 0 ? "Infinity" : "-Infinity";
    return val;
  }
  if (t === "bigint") return `${val.toString()}n`;
  if (t === "string") {
    return val.length > 256 ? val.slice(0, 256) + "..." : val;
  }
  if (t === "function") {
    return `[Function${val.name ? `: ${val.name}` : ""}]`;
  }
  if (t === "symbol") {
    return val.toString();
  }

  if (val instanceof TreeNode) {
    return {
      $type: "TreeNode",
      val: val.val,
      tree: serializeTreeNode(val, 64),
    };
  }
  if (val instanceof ListNode) {
    return {
      $type: "ListNode",
      val: val.val,
      list: serializeListNode(val, 64),
    };
  }

  if (depth >= maxDepth) {
    try {
      const s = Array.isArray(val)
        ? `Array(${val.length})`
        : val instanceof Map
          ? `Map(${val.size})`
          : val instanceof Set
            ? `Set(${val.size})`
            : String(val);
      return s.length > 120 ? s.slice(0, 120) + "..." : s;
    } catch {
      return "<object>";
    }
  }

  if (!seen) seen = new Set();
  if (seen.has(val)) return "<cycle>";

  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    seen.add(val);
    try {
      const len = val.length;
      const limit = Math.min(len, maxItems);
      const items = [];
      for (let i = 0; i < limit; i++) {
        items.push(summarizeValue(val[i], depth + 1, maxDepth, maxItems, seen));
      }
      if (len > maxItems) {
        items.push(`... (${len - maxItems} more)`);
      }
      return items;
    } finally {
      seen.delete(val);
    }
  }

  if (val instanceof Set) {
    seen.add(val);
    try {
      const items = [];
      let count = 0;
      for (const x of val) {
        if (count >= maxItems) {
          items.push(`... (${val.size - maxItems} more)`);
          break;
        }
        items.push(summarizeValue(x, depth + 1, maxDepth, maxItems, seen));
        count++;
      }
      return { $type: "set", items };
    } finally {
      seen.delete(val);
    }
  }

  if (val instanceof Map) {
    seen.add(val);
    try {
      const out = {};
      let count = 0;
      for (const [k, v] of val.entries()) {
        if (count >= maxItems) {
          out["..."] = `(${val.size - maxItems} more)`;
          break;
        }
        out[String(k)] = summarizeValue(v, depth + 1, maxDepth, maxItems, seen);
        count++;
      }
      return out;
    } finally {
      seen.delete(val);
    }
  }

  seen.add(val);
  try {
    const keys = Object.keys(val);
    const out = {};
    const limit = Math.min(keys.length, maxItems);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      out[k] = summarizeValue(val[k], depth + 1, maxDepth, maxItems, seen);
    }
    if (keys.length > maxItems) {
      out["..."] = `(${keys.length - maxItems} more)`;
    }
    return out;
  } catch {
    return "<object>";
  } finally {
    seen.delete(val);
  }
}

export const PREAMBLE_LINES = [
  '"use strict";',
];

export const LINE_OFFSET = PREAMBLE_LINES.length;

/**
 * Generate a wrapped JS module/function body with exact line-offset mapping.
 * scriptLine = userLine + lineOffset (both 1-based).
 */
export function generateHarness(metaData, userCode, testCase) {
  const meta = parseMetaData(metaData);
  const normalized = userCode.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const hasTrailingNl = normalized.endsWith("\n");
  const userLineCount = hasTrailingNl
    ? normalized.split("\n").length - 1
    : normalized.split("\n").length;
  const codeBlock = hasTrailingNl ? normalized : normalized + "\n";
  const entryName = meta.name;

  const epilogue = [
    `if (typeof ${entryName} === "function") return ${entryName};`,
    `if (typeof Solution === "function") {`,
    `  const _s = new Solution();`,
    `  if (typeof _s[${JSON.stringify(entryName)}] === "function") return _s[${JSON.stringify(entryName)}].bind(_s);`,
    `}`,
    `throw new Error("Entry function '${entryName}' not found");`,
  ].join("\n");

  const source = PREAMBLE_LINES.join("\n") + "\n" + codeBlock + epilogue + "\n";
  return {
    source,
    lineOffset: LINE_OFFSET,
    userLineCount,
    entryName,
    meta,
    rawLines: parseTestCaseLines(testCase),
  };
}
