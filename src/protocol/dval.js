// SPDX-License-Identifier: Apache-2.0
// Canonical DVal (Tagged Debug Value IR) constructors, validator, and helpers.
//
// Every local variable value (`stopped.locals[name]`) and expression evaluation
// result (`evalResult.result`) across all language daemons and adapters MUST be
// a valid DVal object with a discriminant `k`. (`exited.returnValue` remains
// raw LeetCode JSON for judge comparison.)

export const DVAL_KINDS = new Set([
  "null",
  "bool",
  "int",
  "float",
  "char",
  "str",
  "bytes",
  "seq",
  "set",
  "map",
  "struct",
  "enum",
  "ptr",
  "tree",
  "list",
  "fn",
  "unavail",
  "raw",
]);

export const SEQ_SUBKINDS = new Set([
  "array",
  "tuple",
  "deque",
  "stack",
  "queue",
  "heap",
]);

export const dNull = (t) => (t ? { k: "null", t } : { k: "null" });
export const dBool = (v, t) => (t ? { k: "bool", v: Boolean(v), t } : { k: "bool", v: Boolean(v) });
export const dInt = (v, t) => (t ? { k: "int", v: String(v), t } : { k: "int", v: String(v) });
export const dFloat = (v, t) => {
  const fv = Number.isNaN(v) ? "NaN" : v === Infinity ? "Inf" : v === -Infinity ? "-Inf" : Number(v);
  return t ? { k: "float", v: fv, t } : { k: "float", v: fv };
};
export const dChar = (v, code, t) => {
  const out = { k: "char", v: String(v) };
  if (typeof code === "number") out.code = code;
  if (t) out.t = t;
  return out;
};
export const dStr = (v, { len, trunc, t } = {}) => {
  const s = String(v);
  const out = { k: "str", v: s };
  if (typeof len === "number" && len !== s.length) out.len = len;
  if (trunc) out.trunc = true;
  if (t) out.t = t;
  return out;
};
export const dBytes = (v, len, t) => {
  const out = { k: "bytes", v: String(v), len: Number(len) };
  if (t) out.t = t;
  return out;
};
export const dSeq = (items, { sub, t, len, ref } = {}) => {
  const out = { k: "seq", len: typeof len === "number" ? len : items.length, items };
  if (sub && sub !== "array") out.sub = sub;
  if (t) out.t = t;
  if (typeof ref === "number") out.ref = ref;
  return out;
};
export const dSet = (items, { t, len, ref } = {}) => {
  const out = { k: "set", len: typeof len === "number" ? len : items.length, items };
  if (t) out.t = t;
  if (typeof ref === "number") out.ref = ref;
  return out;
};
export const dMap = (entries, { t, len, ref } = {}) => {
  const out = { k: "map", len: typeof len === "number" ? len : entries.length, entries };
  if (t) out.t = t;
  if (typeof ref === "number") out.ref = ref;
  return out;
};
export const dStruct = (t, fields, { summary, ref, len } = {}) => {
  const out = { k: "struct", t: String(t || "Object"), fields };
  if (summary) out.summary = summary;
  if (len !== undefined) out.len = len;
  if (typeof ref === "number") out.ref = ref;
  return out;
};
export const dEnum = (variant, { t, payload, fields } = {}) => {
  const out = { k: "enum", variant: String(variant) };
  if (t) out.t = t;
  if (payload !== undefined) out.payload = payload;
  if (fields !== undefined) out.fields = fields;
  return out;
};
export const dPtr = (addr, { t, target, ref } = {}) => {
  const out = { k: "ptr", addr: String(addr) };
  if (t) out.t = t;
  if (target !== undefined) out.target = target;
  if (typeof ref === "number") out.ref = ref;
  return out;
};
export const dTree = (val, nodes, { t, ptr } = {}) => {
  const out = { k: "tree", val, nodes };
  if (t) out.t = t;
  if (ptr) out.ptr = ptr;
  return out;
};
export const dList = (val, nodes, { t, cycleTo, ptr, trunc } = {}) => {
  const out = { k: "list", val, nodes };
  if (t) out.t = t;
  if (typeof cycleTo === "number") out.cycleTo = cycleTo;
  if (trunc) out.trunc = true;
  if (ptr) out.ptr = ptr;
  return out;
};
export const dFn = (name, t) => (t ? { k: "fn", name: String(name), t } : { k: "fn", name: String(name) });
export const dUnavail = (reason) => (reason ? { k: "unavail", reason: String(reason) } : { k: "unavail" });
export const dRaw = (text, t) => (t ? { k: "raw", text: String(text), t } : { k: "raw", text: String(text) });

export function isDVal(x) {
  return Boolean(x && typeof x === "object" && !Array.isArray(x) && typeof x.k === "string" && DVAL_KINDS.has(x.k));
}

/**
 * Validate a DVal recursively. Returns an array of error strings (empty = valid).
 */
export function validateDVal(val, path = "$") {
  const errs = [];
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    return [`${path}: expected DVal object, got ${val === null ? "null" : typeof val}`];
  }
  const { k } = val;
  if (typeof k !== "string" || !DVAL_KINDS.has(k)) {
    return [`${path}: invalid kind ${JSON.stringify(k)}`];
  }
  if (val.t !== undefined && typeof val.t !== "string") {
    errs.push(`${path}.t: expected string`);
  }
  if (val.ref !== undefined && (!Number.isSafeInteger(val.ref) || val.ref < 0)) {
    errs.push(`${path}.ref: expected non-negative integer`);
  }

  if (val.trunc !== undefined && typeof val.trunc !== "boolean") {
    errs.push(`${path}.trunc: expected boolean`);
  }
  const requiresLength = k === "seq" || k === "map" || k === "set" || k === "bytes";
  if (requiresLength || val.len !== undefined) {
    const children = k === "map" ? val.entries : k === "struct" ? val.fields : val.items;
    if (!Number.isSafeInteger(val.len) || val.len < 0) {
      errs.push(`${path}.len: expected non-negative safe integer`);
    } else if (Array.isArray(children) && children.length > val.len) {
      errs.push(`${path}.len: fewer elements than provided`);
    }
  }

  switch (k) {
    case "null":
      break;
    case "bool":
      if (typeof val.v !== "boolean") errs.push(`${path}.v: expected boolean`);
      break;
    case "int":
      if (typeof val.v !== "string" || !/^-?\d+$/.test(val.v)) {
        errs.push(`${path}.v: expected decimal integer string, got ${JSON.stringify(val.v)}`);
      }
      break;
    case "float":
      if (typeof val.v !== "number" && val.v !== "NaN" && val.v !== "Inf" && val.v !== "-Inf") {
        errs.push(`${path}.v: expected number or NaN/Inf/-Inf`);
      }
      break;
    case "char":
      if (typeof val.v !== "string") errs.push(`${path}.v: expected string`);
      if (val.code !== undefined && typeof val.code !== "number") errs.push(`${path}.code: expected number`);
      break;
    case "str":
      if (typeof val.v !== "string") errs.push(`${path}.v: expected string`);
      break;
    case "bytes":
      if (typeof val.v !== "string") errs.push(`${path}.v: expected string`);
      break;
    case "seq":
      if (val.sub !== undefined && !SEQ_SUBKINDS.has(val.sub)) {
        errs.push(`${path}.sub: invalid seq subkind ${JSON.stringify(val.sub)}`);
      }
      if (!Array.isArray(val.items)) {
        errs.push(`${path}.items: expected array`);
      } else {
        for (let i = 0; i < val.items.length; i++) {
          errs.push(...validateDVal(val.items[i], `${path}.items[${i}]`));
        }
      }
      break;
    case "set":
      if (!Array.isArray(val.items)) {
        errs.push(`${path}.items: expected array`);
      } else {
        for (let i = 0; i < val.items.length; i++) {
          errs.push(...validateDVal(val.items[i], `${path}.items[${i}]`));
        }
      }
      break;
    case "map":
      if (!Array.isArray(val.entries)) {
        errs.push(`${path}.entries: expected array`);
      } else {
        for (let i = 0; i < val.entries.length; i++) {
          const pair = val.entries[i];
          if (!Array.isArray(pair) || pair.length !== 2) {
            errs.push(`${path}.entries[${i}]: expected [key, val] pair`);
          } else {
            errs.push(...validateDVal(pair[0], `${path}.entries[${i}][0]`));
            errs.push(...validateDVal(pair[1], `${path}.entries[${i}][1]`));
          }
        }
      }
      break;
    case "struct":
      if (typeof val.t !== "string" || !val.t) errs.push(`${path}.t: struct requires non-empty type name`);
      if (!Array.isArray(val.fields)) {
        errs.push(`${path}.fields: expected array`);
      } else {
        for (let i = 0; i < val.fields.length; i++) {
          const f = val.fields[i];
          if (!Array.isArray(f) || f.length !== 2 || typeof f[0] !== "string") {
            errs.push(`${path}.fields[${i}]: expected [name, DVal] pair`);
          } else {
            errs.push(...validateDVal(f[1], `${path}.fields.${f[0]}`));
          }
        }
      }
      break;
    case "enum":
      if (typeof val.variant !== "string") errs.push(`${path}.variant: expected string`);
      if (val.payload !== undefined) errs.push(...validateDVal(val.payload, `${path}.payload`));
      if (val.fields !== undefined) {
        if (!Array.isArray(val.fields)) {
          errs.push(`${path}.fields: expected array`);
        } else {
          for (let i = 0; i < val.fields.length; i++) {
            const f = val.fields[i];
            if (!Array.isArray(f) || f.length !== 2 || typeof f[0] !== "string") {
              errs.push(`${path}.fields[${i}]: expected [name, DVal] pair`);
            } else {
              errs.push(...validateDVal(f[1], `${path}.fields.${f[0]}`));
            }
          }
        }
      }
      break;
    case "ptr":
      if (typeof val.addr !== "string") errs.push(`${path}.addr: expected string`);
      if (val.target !== undefined) errs.push(...validateDVal(val.target, `${path}.target`));
      break;
    case "tree":
      errs.push(...validateDVal(val.val, `${path}.val`));
      if (!Array.isArray(val.nodes)) {
        errs.push(`${path}.nodes: expected array`);
      } else {
        for (let i = 0; i < val.nodes.length; i++) {
          if (val.nodes[i] !== null) {
            errs.push(...validateDVal(val.nodes[i], `${path}.nodes[${i}]`));
          }
        }
      }
      break;
    case "list":
      errs.push(...validateDVal(val.val, `${path}.val`));
      if (!Array.isArray(val.nodes)) {
        errs.push(`${path}.nodes: expected array`);
      } else {
        for (let i = 0; i < val.nodes.length; i++) {
          errs.push(...validateDVal(val.nodes[i], `${path}.nodes[${i}]`));
        }
      }
      if (val.cycleTo !== undefined && (!Number.isSafeInteger(val.cycleTo) || val.cycleTo < 0 ||
          val.cycleTo >= val.nodes?.length || val.trunc)) {
        errs.push(`${path}.cycleTo: expected index of a displayed node on a complete cycle`);
      }
      break;
    case "fn":
      if (typeof val.name !== "string") errs.push(`${path}.name: expected string`);
      break;
    case "unavail":
      break;
    case "raw":
      if (typeof val.text !== "string") errs.push(`${path}.text: expected string`);
      break;
  }
  return errs;
}

export function validateLocals(locals) {
  if (!locals || typeof locals !== "object" || Array.isArray(locals)) {
    return ["locals: expected plain object"];
  }
  const errs = [];
  for (const [name, val] of Object.entries(locals)) {
    errs.push(...validateDVal(val, `locals.${name}`));
  }
  return errs;
}
