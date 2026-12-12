// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
//
// Problem normalization layer: turns LeetCode's raw `metaData` + test-case text
// into a language-independent *call plan*. Every language runtime consumes the
// same plan, so problem shapes (function / design) and type parsing live here
// once instead of being re-implemented per language.
//
// Plan (version 1):
//   {
//     version: 1,
//     kind: "function" | "design",
//     entry: string | null,          // function: entry name (null = pick the only user function)
//     className: string | null,      // design: class to construct
//     nodeShape: null | "nary" | "graph" | "random_list" | "tree_next",
//     output: null | { paramIndex },  // function: void + in-place output param
//     calls: [{ method, ctor, args: [{ type, value }], returns }],
//     signatures: {                  // test-case independent; compiled runtimes
//       ctor: null | { params: [Type] },   //   generate code from this alone
//       methods: [{ name, params: [Type], returns: Type }],
//     },
//     inputLines: string[],          // raw test-case lines (no JS number round
//                                    // trip, so 64-bit integers stay exact):
//                                    // function = one per arg; design = [names, argLists]
//     warnings: string[],
//   }
//
// Type tree (`type` / `returns`):
//   { kind: "scalar", name: "integer"|"long"|"double"|"boolean"|"string"|"character" }
//   { kind: "array", of: Type }      // both `T[]` and `list<T>`
//   { kind: "ListNode" } | { kind: "TreeNode" }
//   { kind: "node", shape }          // LeetCode's custom `Node` (see nodeShape)
//   { kind: "void" } | { kind: "any" }   // any = JSON pass-through
//
// Values are already JSON-parsed; runtimes only map them to/from native objects.

export const PLAN_VERSION = 1;

export class UnsupportedProblemError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsupportedProblemError";
    this.unsupported = true;
  }
}

const SCALARS = {
  integer: "integer",
  int: "integer",
  long: "long",
  double: "double",
  float: "double",
  boolean: "boolean",
  bool: "boolean",
  string: "string",
  character: "character",
  char: "character",
};

// Types that need a LeetCode-provided runtime object we do not implement yet.
const KNOWN_UNSUPPORTED_TYPES = new Set(["NestedInteger", "Employee", "MountainArray", "Robot", "Master"]);

/**
 * Parse a LeetCode type string (e.g. "list<ListNode>", "integer[][]") into a type tree.
 * `nodeType` resolves LeetCode's custom "Node"/"_Node" when the problem defines one.
 */
export function parseType(raw, nodeType = null) {
  const t = String(raw ?? "").trim();
  if (!t) return { kind: "any" };
  if (t.endsWith("[]")) return { kind: "array", of: parseType(t.slice(0, -2), nodeType) };
  const list = /^list<(.*)>$/.exec(t);
  if (list) return { kind: "array", of: parseType(list[1], nodeType) };
  if (t === "Node" || t === "_Node") return nodeType || { kind: "unsupported", name: t };
  if (SCALARS[t]) return { kind: "scalar", name: SCALARS[t] };
  if (t === "ListNode" || t === "TreeNode") return { kind: t };
  if (t === "void") return { kind: "void" };
  if (KNOWN_UNSUPPORTED_TYPES.has(t)) return { kind: "unsupported", name: t };
  return { kind: "any", name: t };
}

function findUnsupported(type) {
  if (!type) return null;
  if (type.kind === "unsupported") return type.name;
  if (type.kind === "array") return findUnsupported(type.of);
  return null;
}

function replaceKind(type, kind, replacement) {
  if (!type) return type;
  if (type.kind === kind) return replacement;
  if (type.kind === "array") return { kind: "array", of: replaceKind(type.of, kind, replacement) };
  return type;
}

/**
 * LeetCode describes its custom `Node` only through `typescriptCustomType`
 * (class _Node { ... }) or `structures`; the declared param/return types are
 * often placeholders. Returns { shape } | { unsupported: reason } | null.
 */
export function detectCustomShape(meta) {
  const structures = Array.isArray(meta?.structures) ? meta.structures : [];
  for (const s of structures) {
    const members = new Set((s?.members || []).map((m) => m?.name));
    if (s?.name === "TreeNode" && members.has("next")) return { shape: "tree_next" };
  }

  const src = typeof meta?.typescriptCustomType === "string" ? meta.typescriptCustomType : "";
  if (!src.trim()) return null;
  const classes = [...src.matchAll(/class\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  if (classes.length === 0) {
    return { unsupported: "This is an interactive problem: it calls a LeetCode-provided API that is not available locally." };
  }
  if (!classes.includes("_Node")) {
    return { unsupported: `This problem uses LeetCode's custom '${classes[0]}' class, which is not supported yet.` };
  }
  const has = (field) => new RegExp(`\\b${field}\\s*:`).test(src);
  if (has("children")) return { shape: "nary" };
  if (has("neighbors")) return { shape: "graph" };
  if (has("random")) return { shape: "random_list" };
  if (has("topLeft")) return { unsupported: "Quad-tree Node problems are not supported yet." };
  if (has("child") && has("prev")) return { unsupported: "Multilevel doubly linked list problems are not supported yet." };
  if (has("left") && has("right") && has("next")) return { shape: "tree_next" };
  return { unsupported: "This problem uses a custom LeetCode Node type that is not supported yet." };
}

/** Split test-case text into non-empty trimmed lines (LeetCode's one-JSON-value-per-line format). */
export function splitTestCaseLines(testCase) {
  if (Array.isArray(testCase)) return testCase.map((l) => String(l).trim()).filter((l) => l.length > 0);
  return String(testCase ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function parseLine(line, index) {
  try {
    return JSON.parse(line);
  } catch (err) {
    throw new Error(`Test case line ${index + 1} is not valid JSON: ${line.length > 80 ? line.slice(0, 80) + "..." : line}`);
  }
}

function typedArgs(params, values, where, nodeType = null) {
  return params.map((p, j) => {
    const type = parseType(p?.type, nodeType);
    const bad = findUnsupported(type);
    if (bad) {
      throw new UnsupportedProblemError(`Parameter '${p?.name ?? j}'${where} uses LeetCode's '${bad}' type, which is not supported yet.`);
    }
    return { type, value: values[j] === undefined ? null : values[j] };
  });
}

function returnType(ret, where, nodeType = null) {
  const type = parseType(ret?.type || "", nodeType);
  const bad = findUnsupported(type);
  if (bad) throw new UnsupportedProblemError(`The return type${where} is LeetCode's '${bad}' type, which is not supported yet.`);
  return type;
}

function buildDesignPlan(meta, lines) {
  const className = meta.classname;
  if (lines.length < 2) {
    throw new Error(`Design problem '${className}' expects 2 test-case lines (method names, then argument lists), got ${lines.length}.`);
  }
  const names = parseLine(lines[0], 0);
  const argLists = parseLine(lines[1], 1);
  if (!Array.isArray(names) || !Array.isArray(argLists)) {
    throw new Error(`Design problem '${className}': both test-case lines must be JSON arrays.`);
  }
  if (names.length !== argLists.length) {
    throw new Error(`Design problem '${className}': ${names.length} method names but ${argLists.length} argument lists.`);
  }
  const methods = new Map((meta.methods || []).map((m) => [m?.name, m]));
  const ctorParams = Array.isArray(meta.constructor?.params) ? meta.constructor.params : [];
  const calls = names.map((name, i) => {
    const values = Array.isArray(argLists[i]) ? argLists[i] : [];
    if (i === 0 || name === className) {
      if (name !== className) {
        throw new Error(`Design problem: the first call must construct '${className}', got '${name}'.`);
      }
      return { method: className, ctor: true, args: typedArgs(ctorParams, values, " of the constructor"), returns: { kind: "void" } };
    }
    const m = methods.get(name);
    if (!m) throw new Error(`Design problem '${className}': method '${name}' is not declared in metaData.`);
    const params = Array.isArray(m.params) ? m.params : [];
    return {
      method: name,
      ctor: false,
      args: typedArgs(params, values, ` of ${name}()`),
      returns: returnType(m.return, ` of ${name}()`),
    };
  });
  const signatures = {
    ctor: { params: typedArgs(ctorParams, [], " of the constructor").map((a) => a.type) },
    methods: (meta.methods || []).map((m) => ({
      name: m.name,
      params: typedArgs(Array.isArray(m.params) ? m.params : [], [], ` of ${m.name}()`).map((a) => a.type),
      returns: returnType(m.return, ` of ${m.name}()`),
    })),
  };
  return {
    version: PLAN_VERSION,
    kind: "design",
    entry: null,
    className,
    nodeShape: null,
    output: null,
    calls,
    signatures,
    inputLines: lines.slice(0, 2),
    warnings: [],
  };
}

function buildFunctionPlan(meta, lines) {
  const warnings = [];
  const hasMeta = meta && (meta.name !== undefined || Array.isArray(meta.params));
  if (hasMeta && !meta.name) {
    throw new UnsupportedProblemError("This problem has no callable entry in its metaData (LeetCode drives it with a custom harness), so it is not supported yet.");
  }
  const params = Array.isArray(meta?.params) ? meta.params : [];

  // No declared params: pass every line through as untyped JSON.
  if (params.length === 0) {
    const values = lines.map(parseLine);
    return {
      version: PLAN_VERSION,
      kind: "function",
      entry: meta?.name || null,
      className: null,
      nodeShape: null,
      output: null,
      calls: [{
        method: meta?.name || null,
        ctor: false,
        args: values.map((value) => ({ type: { kind: "any" }, value })),
        returns: returnType(meta?.return, ""),
      }],
      signatures: {
        ctor: null,
        methods: [{ name: meta?.name || null, params: values.map(() => ({ kind: "any" })), returns: returnType(meta?.return, "") }],
      },
      inputLines: lines.slice(),
      warnings: hasMeta ? warnings : ["No metaData: arguments are passed as raw JSON."],
    };
  }

  if (lines.length < params.length) {
    throw new Error(`Expected ${params.length} test-case line(s) for ${params.map((p) => p?.name).join(", ")}, got ${lines.length}.`);
  }
  const values = params.map((_, i) => parseLine(lines[i], i));

  const custom = detectCustomShape(meta);
  if (custom?.unsupported) throw new UnsupportedProblemError(custom.unsupported);
  const shape = custom?.shape || null;
  const nodeType = shape ? { kind: "node", shape } : null;

  let args = typedArgs(params, values, "", nodeType);
  let returns = returnType(meta.return, "", nodeType);
  if (shape === "tree_next") {
    args = args.map((a) => ({ ...a, type: replaceKind(a.type, "TreeNode", nodeType) }));
    returns = replaceKind(returns, "TreeNode", nodeType);
  } else if (shape === "random_list") {
    args = args.map((a) => ({ ...a, type: replaceKind(a.type, "ListNode", nodeType) }));
    returns = replaceKind(returns, "ListNode", nodeType);
  } else if (shape === "nary") {
    // metaData declares the root as a placeholder (e.g. "integer").
    args[0] = { ...args[0], type: nodeType };
    if (returns.kind === "TreeNode" || returns.kind === "any") returns = nodeType;
  } else if (shape === "graph") {
    // metaData declares an edge list in and "boolean" out; the user sees Nodes.
    args[0] = { ...args[0], type: nodeType };
    returns = nodeType;
  }

  let output = null;
  if (returns.kind === "void" && meta.output && Object.prototype.hasOwnProperty.call(meta.output, "paramindex")) {
    const idx = Number(meta.output.paramindex);
    if (Number.isInteger(idx) && idx >= 0 && idx < args.length) output = { paramIndex: idx };
  }
  if (meta.manual && !shape) {
    warnings.push("LeetCode uses a custom driver for this problem; the local harness may not match it exactly.");
  }

  return {
    version: PLAN_VERSION,
    kind: "function",
    entry: meta.name,
    className: null,
    nodeShape: shape,
    output,
    calls: [{ method: meta.name, ctor: false, args, returns }],
    signatures: { ctor: null, methods: [{ name: meta.name, params: args.map((a) => a.type), returns }] },
    inputLines: lines.slice(0, params.length),
    warnings,
  };
}

/**
 * Build the call plan. Throws UnsupportedProblemError for problem shapes no
 * runtime can run, and Error for malformed test cases.
 * @param {object|string|null} metaData
 * @param {string|string[]} testCase
 */
export function legacyFunctionCommand(command) {
  if (command.cmd !== "start") return command;
  const plan = buildCallPlan(command.metaData, command.testCase);
  if (plan.kind !== "function") {
    throw new Error("This runtime supports function problems only; design problems require native CallPlan support.");
  }
  const [call] = plan.calls;
  const metadata = typeof command.metaData === "string" ? JSON.parse(command.metaData) : command.metaData;
  return {
    ...command,
    metaData: { ...metadata, name: call.method ?? metadata?.name },
    testCase: plan.inputLines.join("\n"),
  };
}

export function buildCallPlan(metaData, testCase) {
  let meta = metaData;
  if (typeof meta === "string") {
    meta = meta.trim() ? JSON.parse(meta) : {};
  }
  if (!meta || typeof meta !== "object") meta = {};
  const lines = splitTestCaseLines(testCase);
  if (meta.systemdesign || (meta.classname && Array.isArray(meta.methods))) {
    if (!meta.classname) throw new UnsupportedProblemError("Design problem metaData has no classname.");
    return buildDesignPlan(meta, lines);
  }
  return buildFunctionPlan(meta, lines);
}
