// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// LeetCode JS/TS preinstalled libraries bundle (zero-dependency, self-contained
// so installLeetCodeJsLibs.toString() can be injected into CDP or QuickJS).
//
// Provides:
//   - @datastructures-js/priority-queue (PriorityQueue, MinPriorityQueue, MaxPriorityQueue; v5 & v6 compatible)
//   - @datastructures-js/heap           (Heap, MinHeap, MaxHeap)
//   - @datastructures-js/queue          (Queue)
//   - @datastructures-js/deque          (Deque)
//   - @datastructures-js/stack          (Stack)
//   - lodash (_)                        (common algorithm utilities)
//   - structuredClone                   (polyfill when absent)
//   - require()                         (shim for the above packages)

export function installLeetCodeJsLibs(g) {
  if (!g || g.__lcJsLibsInstalled) return;
  g.__lcJsLibsInstalled = true;

  // ---- Binary Heap (@datastructures-js/heap) --------------------------------
  class Heap {
    constructor(compare, values) {
      if (typeof compare !== "function") {
        throw new Error("Heap constructor expects a compare function");
      }
      this._compare = compare;
      this._nodes = Array.isArray(values) ? values.slice() : [];
      this._leaf = null;
      if (this._nodes.length > 0) this.fix();
    }
    _hasLeft(i) { return 2 * i + 1 < this._nodes.length; }
    _hasRight(i) { return 2 * i + 2 < this._nodes.length; }
    _swap(i, j) {
      const tmp = this._nodes[i];
      this._nodes[i] = this._nodes[j];
      this._nodes[j] = tmp;
    }
    _shouldSwap(parentIdx, childIdx) {
      if (parentIdx < 0 || parentIdx >= this._nodes.length) return false;
      if (childIdx < 0 || childIdx >= this._nodes.length) return false;
      return this._compare(this._nodes[parentIdx], this._nodes[childIdx]) > 0;
    }
    _compareChildrenOf(parentIdx) {
      const left = 2 * parentIdx + 1;
      const right = 2 * parentIdx + 2;
      if (right >= this._nodes.length) return left;
      return this._compare(this._nodes[left], this._nodes[right]) > 0 ? right : left;
    }
    _heapifyUp(startIdx) {
      let child = startIdx;
      let parent = (child - 1) >> 1;
      while (child > 0 && this._shouldSwap(parent, child)) {
        this._swap(parent, child);
        child = parent;
        parent = (child - 1) >> 1;
      }
    }
    _heapifyDown(startIdx) {
      let parent = startIdx;
      while (this._hasLeft(parent)) {
        const child = this._compareChildrenOf(parent);
        if (!this._shouldSwap(parent, child)) break;
        this._swap(parent, child);
        parent = child;
      }
    }
    insert(value) {
      this._nodes.push(value);
      this._heapifyUp(this._nodes.length - 1);
      if (this._leaf === null || this._compare(value, this._leaf) > 0) {
        this._leaf = value;
      }
      return this;
    }
    push(value) { return this.insert(value); }
    extractRoot() {
      if (this._nodes.length === 0) return null;
      const root = this._nodes[0];
      const last = this._nodes.pop();
      if (this._nodes.length > 0) {
        this._nodes[0] = last;
        this._heapifyDown(0);
      } else {
        this._leaf = null;
      }
      return root;
    }
    pop() { return this.extractRoot(); }
    root() { return this._nodes.length > 0 ? this._nodes[0] : null; }
    top() { return this.root(); }
    peek() { return this.root(); }
    leaf() { return this._nodes.length > 0 ? this._leaf : null; }
    size() { return this._nodes.length; }
    isEmpty() { return this._nodes.length === 0; }
    clear() { this._nodes = []; this._leaf = null; }
    toArray() { return this._nodes.slice(); }
    clone() { return new Heap(this._compare, this._nodes); }
    fix() {
      for (let i = (this._nodes.length >> 1) - 1; i >= 0; i--) {
        this._heapifyDown(i);
      }
      this._leaf = null;
      for (let i = this._nodes.length >> 1; i < this._nodes.length; i++) {
        if (this._leaf === null || this._compare(this._nodes[i], this._leaf) > 0) {
          this._leaf = this._nodes[i];
        }
      }
      return this;
    }
    sort() {
      const copy = this.clone();
      const out = [];
      while (!copy.isEmpty()) out.push(copy.pop());
      return out;
    }
    [Symbol.iterator]() {
      let i = 0;
      const arr = this._nodes;
      return {
        next() {
          return i < arr.length ? { value: arr[i++], done: false } : { value: undefined, done: true };
        },
      };
    }
    static heapify(values, compare) {
      return new Heap(compare, values);
    }
  }

  const _defaultMinCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const _defaultMaxCmp = (a, b) => (a > b ? -1 : a < b ? 1 : 0);

  class MinHeap extends Heap {
    constructor(values) { super(_defaultMinCmp, values); }
    static heapify(values) { return new MinHeap(values); }
  }

  class MaxHeap extends Heap {
    constructor(values) { super(_defaultMaxCmp, values); }
    static heapify(values) { return new MaxHeap(values); }
  }

  // ---- PriorityQueue (@datastructures-js/priority-queue v5 & v6) ------------
  class PriorityQueue {
    constructor(compareOrOpts, values) {
      const compare = typeof compareOrOpts === "function"
        ? compareOrOpts
        : (compareOrOpts && typeof compareOrOpts.compare === "function" ? compareOrOpts.compare : _defaultMinCmp);
      this._heap = new Heap(compare, values);
    }
    enqueue(value) { this._heap.insert(value); return this; }
    push(value) { return this.enqueue(value); }
    dequeue() { return this._heap.extractRoot(); }
    pop() { return this.dequeue(); }
    front() { return this._heap.root(); }
    top() { return this.front(); }
    peek() { return this.front(); }
    back() { return this._heap.leaf(); }
    size() { return this._heap.size(); }
    isEmpty() { return this._heap.isEmpty(); }
    clear() { this._heap.clear(); }
    toArray() { return this._heap.sort(); }
    remove(cb) {
      const removed = [];
      const kept = [];
      for (const v of this._heap._nodes) {
        if (cb(v)) removed.push(v);
        else kept.push(v);
      }
      this._heap._nodes = kept;
      this._heap.fix();
      return removed;
    }
    [Symbol.iterator]() {
      const copy = new PriorityQueue(this._heap._compare, this._heap._nodes);
      return {
        next() {
          return copy.isEmpty() ? { value: undefined, done: true } : { value: copy.dequeue(), done: false };
        },
      };
    }
    static fromArray(values, compare) {
      return new PriorityQueue(compare, values);
    }
  }

  function _makeDirectedPQ(isMax) {
    const dir = isMax ? -1 : 1;
    return class DirectedPriorityQueue {
      constructor(optOrFn, values) {
        // v5 style: new MinPriorityQueue({ priority: fn }) or { compare: fn }
        // v6 style: new MinPriorityQueue((x) => x.val) or new MinPriorityQueue()
        this._v5Wrap = false;
        this._getPrio = null;
        let cmp;
        if (typeof optOrFn === "function") {
          this._getPrio = optOrFn;
          cmp = (a, b) => {
            const pa = optOrFn(a), pb = optOrFn(b);
            return pa < pb ? -dir : pa > pb ? dir : 0;
          };
        } else if (optOrFn && typeof optOrFn === "object") {
          if (typeof optOrFn.compare === "function") {
            cmp = optOrFn.compare;
          } else if (typeof optOrFn.priority === "function") {
            this._v5Wrap = true;
            this._getPrio = optOrFn.priority;
            cmp = (a, b) => (a.priority < b.priority ? -dir : a.priority > b.priority ? dir : 0);
          } else {
            cmp = (a, b) => (a < b ? -dir : a > b ? dir : 0);
          }
        } else {
          cmp = (a, b) => (a < b ? -dir : a > b ? dir : 0);
        }
        this._cmp = cmp;
        this._heap = new Heap(cmp);
        if (Array.isArray(values)) {
          for (const v of values) this.enqueue(v);
        }
      }
      enqueue(element, priority) {
        if (arguments.length >= 2 && priority !== undefined) {
          if (!this._v5Wrap) {
            this._v5Wrap = true;
            this._heap._compare = (a, b) => (a.priority < b.priority ? -dir : a.priority > b.priority ? dir : 0);
          }
          this._heap.insert({ priority, element });
          return this;
        }
        if (this._v5Wrap) {
          const p = this._getPrio ? this._getPrio(element) : element;
          this._heap.insert({ priority: p, element });
          return this;
        }
        this._heap.insert(element);
        return this;
      }
      push(element, priority) {
        return arguments.length >= 2 ? this.enqueue(element, priority) : this.enqueue(element);
      }
      dequeue() { return this._heap.extractRoot(); }
      pop() { return this.dequeue(); }
      front() { return this._heap.root(); }
      top() { return this.front(); }
      peek() { return this.front(); }
      back() { return this._heap.leaf(); }
      size() { return this._heap.size(); }
      isEmpty() { return this._heap.isEmpty(); }
      clear() { this._heap.clear(); }
      toArray() { return this._heap.sort(); }
      remove(cb) {
        const removed = [];
        const kept = [];
        for (const v of this._heap._nodes) {
          if (cb(v)) removed.push(v);
          else kept.push(v);
        }
        this._heap._nodes = kept;
        this._heap.fix();
        return removed;
      }
      [Symbol.iterator]() {
        const copy = new Heap(this._heap._compare, this._heap._nodes);
        return {
          next() {
            return copy.isEmpty() ? { value: undefined, done: true } : { value: copy.extractRoot(), done: false };
          },
        };
      }
      static fromArray(values, optOrFn) {
        return new DirectedPriorityQueue(optOrFn, values);
      }
    };
  }

  const MinPriorityQueue = _makeDirectedPQ(false);
  const MaxPriorityQueue = _makeDirectedPQ(true);

  // ---- Queue (@datastructures-js/queue) -------------------------------------
  class Queue {
    constructor(elements) {
      this._elements = Array.isArray(elements) ? elements.slice() : [];
      this._offset = 0;
    }
    enqueue(element) { this._elements.push(element); return this; }
    push(element) { return this.enqueue(element); }
    dequeue() {
      if (this.isEmpty()) return null;
      const first = this._elements[this._offset++];
      if (this._offset * 2 >= this._elements.length) {
        this._elements = this._elements.slice(this._offset);
        this._offset = 0;
      }
      return first;
    }
    pop() { return this.dequeue(); }
    front() { return this.isEmpty() ? null : this._elements[this._offset]; }
    back() { return this.isEmpty() ? null : this._elements[this._elements.length - 1]; }
    size() { return this._elements.length - this._offset; }
    isEmpty() { return this.size() === 0; }
    toArray() { return this._elements.slice(this._offset); }
    clear() { this._elements = []; this._offset = 0; }
    clone() { return new Queue(this.toArray()); }
    [Symbol.iterator]() {
      let i = this._offset;
      const arr = this._elements;
      return {
        next() {
          return i < arr.length ? { value: arr[i++], done: false } : { value: undefined, done: true };
        },
      };
    }
    static fromArray(list) { return new Queue(list); }
  }

  // ---- Deque (@datastructures-js/deque) -------------------------------------
  class Deque {
    constructor(elements) {
      this._front = [];
      this._back = Array.isArray(elements) ? elements.slice() : [];
      this._frontOff = 0;
      this._backOff = 0;
    }
    pushFront(el) {
      if (this._frontOff > 0) {
        this._front[--this._frontOff] = el;
      } else {
        this._front.push(el);
      }
      return this;
    }
    pushBack(el) { this._back.push(el); return this; }
    popFront() {
      if (this._front.length > this._frontOff) {
        const v = this._front.pop();
        return v;
      }
      if (this._back.length > this._backOff) {
        const v = this._back[this._backOff++];
        if (this._backOff * 2 >= this._back.length) {
          this._back = this._back.slice(this._backOff);
          this._backOff = 0;
        }
        return v;
      }
      return null;
    }
    popBack() {
      if (this._back.length > this._backOff) {
        return this._back.pop();
      }
      if (this._front.length > this._frontOff) {
        const v = this._front[this._frontOff++];
        if (this._frontOff * 2 >= this._front.length) {
          this._front = this._front.slice(this._frontOff);
          this._frontOff = 0;
        }
        return v;
      }
      return null;
    }
    front() {
      if (this._front.length > this._frontOff) return this._front[this._front.length - 1];
      if (this._back.length > this._backOff) return this._back[this._backOff];
      return null;
    }
    back() {
      if (this._back.length > this._backOff) return this._back[this._back.length - 1];
      if (this._front.length > this._frontOff) return this._front[this._frontOff];
      return null;
    }
    size() { return (this._front.length - this._frontOff) + (this._back.length - this._backOff); }
    isEmpty() { return this.size() === 0; }
    toArray() {
      const out = [];
      for (let i = this._front.length - 1; i >= this._frontOff; i--) out.push(this._front[i]);
      for (let i = this._backOff; i < this._back.length; i++) out.push(this._back[i]);
      return out;
    }
    clear() { this._front = []; this._back = []; this._frontOff = 0; this._backOff = 0; }
    clone() { return new Deque(this.toArray()); }
    [Symbol.iterator]() { return this.toArray()[Symbol.iterator](); }
    static fromArray(list) { return new Deque(list); }
  }

  // ---- Stack (@datastructures-js/stack) -------------------------------------
  class Stack {
    constructor(elements) { this._elements = Array.isArray(elements) ? elements.slice() : []; }
    push(el) { this._elements.push(el); return this; }
    pop() { return this._elements.length ? this._elements.pop() : null; }
    peek() { return this._elements.length ? this._elements[this._elements.length - 1] : null; }
    size() { return this._elements.length; }
    isEmpty() { return this._elements.length === 0; }
    toArray() { return this._elements.slice(); }
    clear() { this._elements = []; }
    clone() { return new Stack(this._elements); }
    [Symbol.iterator]() { return this._elements[Symbol.iterator](); }
    static fromArray(list) { return new Stack(list); }
  }

  // ---- structuredClone polyfill & lodash (_) subset -------------------------
  function _cloneDeep(val, seen) {
    if (val === null || typeof val !== "object") return val;
    if (!seen) seen = new Map();
    if (seen.has(val)) return seen.get(val);
    if (val instanceof Date) return new Date(val.getTime());
    if (val instanceof RegExp) return new RegExp(val.source, val.flags);
    if (ArrayBuffer.isView(val)) return new val.constructor(val);
    if (val instanceof Map) {
      const m = new Map();
      seen.set(val, m);
      for (const [k, v] of val) m.set(_cloneDeep(k, seen), _cloneDeep(v, seen));
      return m;
    }
    if (val instanceof Set) {
      const s = new Set();
      seen.set(val, s);
      for (const v of val) s.add(_cloneDeep(v, seen));
      return s;
    }
    if (Array.isArray(val)) {
      const arr = new Array(val.length);
      seen.set(val, arr);
      for (let i = 0; i < val.length; i++) arr[i] = _cloneDeep(val[i], seen);
      return arr;
    }
    const obj = {};
    seen.set(val, obj);
    for (const k of Object.keys(val)) obj[k] = _cloneDeep(val[k], seen);
    return obj;
  }

  function _isEqual(a, b, seen) {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (!seen) seen = new Map();
    if (seen.get(a) === b) return true;
    seen.set(a, b);
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!_isEqual(a[i], b[i], seen)) return false;
      return true;
    }
    if (a instanceof Map && b instanceof Map) {
      if (a.size !== b.size) return false;
      for (const [k, v] of a) if (!b.has(k) || !_isEqual(v, b.get(k), seen)) return false;
      return true;
    }
    if (a instanceof Set && b instanceof Set) {
      if (a.size !== b.size) return false;
      for (const v of a) if (!b.has(v)) return false;
      return true;
    }
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !_isEqual(a[k], b[k], seen)) return false;
    }
    return true;
  }

  const _iter = (fn) => (typeof fn === "function" ? fn : (typeof fn === "string" ? (x) => x?.[fn] : (x) => x));

  const _ = {
    cloneDeep: (v) => _cloneDeep(v),
    isEqual: (a, b) => _isEqual(a, b),
    sum: (arr) => (arr || []).reduce((s, x) => s + x, 0),
    sumBy: (arr, fn) => { const f = _iter(fn); return (arr || []).reduce((s, x) => s + f(x), 0); },
    mean: (arr) => (arr && arr.length ? _.sum(arr) / arr.length : NaN),
    max: (arr) => {
      if (!arr || !arr.length) return undefined;
      let m = arr[0];
      for (let i = 1; i < arr.length; i++) if (arr[i] > m) m = arr[i];
      return m;
    },
    min: (arr) => {
      if (!arr || !arr.length) return undefined;
      let m = arr[0];
      for (let i = 1; i < arr.length; i++) if (arr[i] < m) m = arr[i];
      return m;
    },
    maxBy: (arr, fn) => {
      if (!arr || !arr.length) return undefined;
      const f = _iter(fn);
      let best = arr[0], bestV = f(best);
      for (let i = 1; i < arr.length; i++) { const v = f(arr[i]); if (v > bestV) { best = arr[i]; bestV = v; } }
      return best;
    },
    minBy: (arr, fn) => {
      if (!arr || !arr.length) return undefined;
      const f = _iter(fn);
      let best = arr[0], bestV = f(best);
      for (let i = 1; i < arr.length; i++) { const v = f(arr[i]); if (v < bestV) { best = arr[i]; bestV = v; } }
      return best;
    },
    countBy: (arr, fn) => {
      const f = _iter(fn), out = {};
      for (const x of arr || []) { const k = String(f(x)); out[k] = (out[k] || 0) + 1; }
      return out;
    },
    groupBy: (arr, fn) => {
      const f = _iter(fn), out = {};
      for (const x of arr || []) { const k = String(f(x)); (out[k] ||= []).push(x); }
      return out;
    },
    uniq: (arr) => Array.from(new Set(arr || [])),
    uniqBy: (arr, fn) => {
      const f = _iter(fn), seen = new Set(), out = [];
      for (const x of arr || []) { const k = f(x); if (!seen.has(k)) { seen.add(k); out.push(x); } }
      return out;
    },
    flatten: (arr) => (arr || []).flat(1),
    flattenDeep: (arr) => (arr || []).flat(Infinity),
    chunk: (arr, size = 1) => {
      const out = [], n = Math.max(1, Math.floor(size));
      for (let i = 0; i < (arr || []).length; i += n) out.push(arr.slice(i, i + n));
      return out;
    },
    zip: (...arrs) => {
      const len = Math.max(0, ...arrs.map((a) => (a ? a.length : 0)));
      const out = [];
      for (let i = 0; i < len; i++) out.push(arrs.map((a) => (a ? a[i] : undefined)));
      return out;
    },
    range: (start, end, step) => {
      if (end === undefined) { end = start; start = 0; }
      if (step === undefined) step = start < end ? 1 : -1;
      const out = [];
      if (step === 0) return out;
      for (let x = start; step > 0 ? x < end : x > end; x += step) out.push(x);
      return out;
    },
    times: (n, fn) => {
      const f = typeof fn === "function" ? fn : (i) => i;
      const out = [];
      for (let i = 0; i < n; i++) out.push(f(i));
      return out;
    },
    sortBy: (arr, fn) => {
      const f = _iter(fn);
      return (arr || []).slice().sort((a, b) => {
        const va = f(a), vb = f(b);
        return va < vb ? -1 : va > vb ? 1 : 0;
      });
    },
    intersection: (...arrs) => {
      if (!arrs.length) return [];
      const sets = arrs.slice(1).map((a) => new Set(a || []));
      return _.uniq(arrs[0]).filter((x) => sets.every((s) => s.has(x)));
    },
    union: (...arrs) => _.uniq(arrs.flat()),
    difference: (arr, ...others) => {
      const drop = new Set(others.flat());
      return (arr || []).filter((x) => !drop.has(x));
    },
    clamp: (n, lo, hi) => (hi === undefined ? Math.min(n, lo) : Math.min(Math.max(n, lo), hi)),
    isEmpty: (v) => v == null || (Array.isArray(v) || typeof v === "string" ? v.length === 0 : (v instanceof Map || v instanceof Set ? v.size === 0 : Object.keys(v).length === 0)),
    isNil: (v) => v == null,
    sortedIndex: (arr, val) => {
      let lo = 0, hi = (arr || []).length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] < val) lo = mid + 1; else hi = mid; }
      return lo;
    },
    sortedLastIndex: (arr, val) => {
      let lo = 0, hi = (arr || []).length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] <= val) lo = mid + 1; else hi = mid; }
      return lo;
    },
    memoize: (fn, resolver) => {
      const cache = new Map();
      const memo = function (...args) {
        const key = resolver ? resolver.apply(this, args) : args[0];
        if (cache.has(key)) return cache.get(key);
        const res = fn.apply(this, args);
        cache.set(key, res);
        return res;
      };
      memo.cache = cache;
      return memo;
    },
  };

  // ---- Install globals ------------------------------------------------------
  const globals = {
    Heap, MinHeap, MaxHeap,
    PriorityQueue, MinPriorityQueue, MaxPriorityQueue,
    Queue, Deque, Stack,
    _,
  };
  for (const [k, v] of Object.entries(globals)) {
    if (typeof g[k] === "undefined") g[k] = v;
  }
  if (typeof g.structuredClone !== "function") {
    g.structuredClone = (v) => _cloneDeep(v);
  }

  // ---- CommonJS require() shim for LeetCode packages ------------------------
  const pkgMap = {
    "@datastructures-js/priority-queue": { PriorityQueue, MinPriorityQueue, MaxPriorityQueue },
    "@datastructures-js/heap": { Heap, MinHeap, MaxHeap },
    "@datastructures-js/queue": { Queue },
    "@datastructures-js/deque": { Deque },
    "@datastructures-js/stack": { Stack },
    "lodash": _,
  };
  if (typeof g.require !== "function") {
    g.require = (name) => {
      if (Object.prototype.hasOwnProperty.call(pkgMap, name)) return pkgMap[name];
      throw new Error(`Cannot find module '${name}'`);
    };
  }
}
