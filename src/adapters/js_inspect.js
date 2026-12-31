// SPDX-License-Identifier: Apache-2.0
// Both QuickJS and CDP inject this function's source into the debuggee.
// Keep it self-contained. Only explicit evaluation may invoke user getters.
export function __lcSerialize(value, start = 0, count = 32) {
  const maxNodes = 64;
  const maxDepth = 3;
  const maxString = 256;
  const accessor = Symbol();
  const active = new Set();
  const TreeNode = globalThis.__lcTreeNodeCls;
  const ListNode = globalThis.__lcListNodeCls;
  if (!Array.isArray(globalThis.__lcRefTable)) globalThis.__lcRefTable = [null];

  function own(obj, key) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!descriptor) return undefined;
    return "value" in descriptor ? descriptor.value : accessor;
  }

  function typeName(obj, fallback) {
    const proto = Object.getPrototypeOf(obj);
    const ctor = proto && own(proto, "constructor");
    const name = typeof ctor === "function" && own(ctor, "name");
    return typeof name === "string" && name ? name : fallback;
  }

  function builtin(obj, prototype, key) {
    return Object.getOwnPropertyDescriptor(prototype, key).get.call(obj);
  }

  function page(obj, result, end) {
    if (end < result.len) result.ref = globalThis.__lcRefTable.push(obj) - 1;
    return result;
  }

  function tree(root, depth) {
    const nodes = [];
    const queue = [root];
    const seen = new Set();
    let head = 0;
    while (head < queue.length && seen.size < maxNodes) {
      const cur = queue[head++];
      if (cur == null) {
        nodes.push(null);
      } else if (cur === accessor) {
        nodes.push({ k: "raw", text: "<accessor>" });
      } else if (seen.has(cur)) {
        nodes.push({ k: "raw", text: "<cycle>" });
      } else {
        seen.add(cur);
        nodes.push(serialize(own(cur, "val"), depth + 1));
        queue.push(own(cur, "left"), own(cur, "right"));
      }
    }
    while (nodes.length && nodes[nodes.length - 1] === null) nodes.pop();
    const result = { k: "tree", val: nodes[0], nodes };
    if (queue.slice(head).some(child => child != null)) result.trunc = true;
    return result;
  }

  function list(root, depth) {
    const nodes = [];
    const seen = new Map();
    let cur = root;
    while (cur != null && cur !== accessor && !seen.has(cur) && nodes.length < maxNodes) {
      seen.set(cur, nodes.length);
      nodes.push(serialize(own(cur, "val"), depth + 1));
      cur = own(cur, "next");
    }
    const result = { k: "list", val: nodes[0], nodes };
    if (seen.has(cur)) result.cycleTo = seen.get(cur);
    else if (cur != null) result.trunc = true;
    return result;
  }

  function collection(obj, depth, offset) {
    if (TreeNode && obj instanceof TreeNode) return tree(obj, depth);
    if (ListNode && obj instanceof ListNode) return list(obj, depth);
    const limit = depth >= maxDepth ? 0 : depth === 0 ? Math.min(128, Math.max(1, count)) : 32;
    if (ArrayBuffer.isView(obj)) {
      let values = obj;
      let len;
      if (obj instanceof DataView) {
        const buffer = builtin(obj, DataView.prototype, "buffer");
        const byteOffset = builtin(obj, DataView.prototype, "byteOffset");
        len = builtin(obj, DataView.prototype, "byteLength");
        values = new Uint8Array(buffer, byteOffset, len);
      } else {
        len = builtin(obj, Object.getPrototypeOf(Uint8Array.prototype), "length");
      }
      const items = [];
      const end = Math.min(len, offset + limit);
      for (let i = offset; i < end; i++) items.push(serialize(values[i], depth + 1));
      return page(obj, { k: "seq", t: typeName(obj, "TypedArray"), len, items }, end);
    }
    if (Array.isArray(obj)) {
      const len = obj.length;
      const items = [];
      const end = Math.min(len, offset + limit);
      for (let i = offset; i < end; i++) items.push(serialize(own(obj, i), depth + 1));
      return page(obj, { k: "seq", len, items }, end);
    }
    if (obj instanceof Map || obj instanceof Set) {
      const isMap = obj instanceof Map;
      const len = builtin(obj, isMap ? Map.prototype : Set.prototype, "size");
      const end = Math.min(len, offset + limit);
      const items = [];
      if (end > offset) {
        const iterator = isMap ? Map.prototype.entries.call(obj) : Set.prototype.values.call(obj);
        let index = 0;
        for (const item of iterator) {
          if (index++ < offset) continue;
          if (isMap) items.push([serialize(item[0], depth + 1), serialize(item[1], depth + 1)]);
          else items.push(serialize(item, depth + 1));
          if (index >= end) break;
        }
      }
      const result = isMap ? { k: "map", t: "Map", len, entries: items } : { k: "set", t: "Set", len, items };
      return page(obj, result, end);
    }
    const keys = Object.keys(obj);
    const fields = [];
    const end = Math.min(keys.length, offset + limit);
    for (let i = offset; i < end; i++) {
      const key = keys[i];
      fields.push([key, serialize(own(obj, key), depth + 1)]);
    }
    return page(obj, { k: "struct", t: typeName(obj, "Object"), len: keys.length, fields }, end);
  }

  function serialize(v, depth, offset = 0) {
    if (v === null) return { k: "null" };
    if (v === undefined) return { k: "null", t: "undefined" };
    if (v === accessor) return { k: "raw", text: "<accessor>" };
    switch (typeof v) {
      case "boolean": return { k: "bool", v };
      case "number":
        if (Number.isNaN(v)) return { k: "float", v: "NaN" };
        if (v === Infinity) return { k: "float", v: "Inf" };
        if (v === -Infinity) return { k: "float", v: "-Inf" };
        return Number.isSafeInteger(v) ? { k: "int", v: String(v) } : { k: "float", v };
      case "bigint": return { k: "int", v: String(v), t: "bigint" };
      case "string":
        if (v.length > maxString) return { k: "str", v: v.slice(0, maxString), len: v.length, trunc: true };
        return { k: "str", v };
      case "function": {
        const name = own(v, "name");
        return { k: "fn", name: typeof name === "string" && name || "anonymous" };
      }
      case "symbol": return { k: "raw", t: "symbol", text: String(v) };
    }
    if (active.has(v)) return { k: "raw", text: "<cycle>" };
    active.add(v);
    try {
      return collection(v, depth, offset);
    } finally {
      active.delete(v);
    }
  }

  return serialize(value, 0, start);
}
