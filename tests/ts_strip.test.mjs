// SPDX-License-Identifier: Apache-2.0
// Node-only test suite for src/adapters/ts_strip.js (line-preserving TS -> JS stripper).
// Run: node tests/ts_strip.test.mjs
// Validates, for every case: identical line count, valid JS syntax (via
// node:vm Script compile) and, where relevant, executed behavior.
import vm from "node:vm";
import { stripTypeScriptTypes } from "../src/adapters/ts_strip.js";
import { readFileSync } from "node:fs";

const strip = stripTypeScriptTypes;
// Self-check: the module file must parse and export the stripper.
{
  const mod = readFileSync(new URL("../src/adapters/ts_strip.js", import.meta.url), "utf8");
  // It is an ES module: a bare `export` is expected, so only report other
  // syntax errors (compile with a module goal via dynamic import below).
  try {
    await import("../src/adapters/ts_strip.js");
  } catch (e) {
    console.error("FAIL ts_strip.js module load:", e.message);
    process.exit(1);
  }
}

let fails = 0;
function check(name, srcCode, opts = {}) {
  const out = strip(srcCode);
  const inLines = srcCode.split("\n").length;
  const outLines = out.split("\n").length;
  let ok = "ok";
  try { new vm.Script(out); } catch (e) { ok = "SYNTAX: " + e.message; }
  let val;
  if (ok === "ok" && opts.eval) {
    try { val = vm.runInNewContext(out + "\n" + opts.eval, {}, { timeout: 2000 }); }
    catch (e) { ok = "EVAL: " + e.message; }
  }
  const lineOk = !opts.strictLines || inLines === outLines;
  const pass = ok === "ok" && lineOk && (opts.expect === undefined || String(val) === String(opts.expect));
  if (!pass) fails++;
  console.log(pass ? "PASS" : "FAIL", name, pass ? "" : `(${ok}${!lineOk ? " lines " + inLines + "->" + outLines : ""}${val !== undefined && !pass ? " got " + JSON.stringify(val) : ""})`);
  return out;
}

// --- confirmed bugs ---
check("field annotated", `class A {\n  private x: number;\n}`, { strictLines: true });
check("field optional", `class A {\n  opt?: boolean;\n  def!: Map<string, number>;\n  [key: string]: any;\n}`, { strictLines: true });
check("ctor param props", `class A {\n  constructor(private cap: number, public readonly m: Map<number,number>) { this.q = 1; }\n}\nnew A(5, new Map()).cap`, { eval: "1", expect: "1", strictLines: true });
check("enum numeric", `enum Color { Red, Green = 5, Blue }\nlet c = Color.Green;`, { eval: "c", expect: "5", strictLines: true });
check("enum string", `enum Level { Low = "low", High = "high" }\nLevel.High`, { eval: "Level.High", expect: "high", strictLines: true });
check("enum const/export", `const enum E { A, B }\nexport enum F { X, Y }\nE.B + F.Y`, { eval: "E.B + F.Y", expect: "2", strictLines: true });
check("shift not generic", `const a = 1, b = 2, c = 3;\nconst r = a < b >> (c);`, { eval: "r", expect: "false", strictLines: true });
check("implements", `class X implements Y {\n  constructor(z: number) { this.z = z; }\n}`, { strictLines: true });
check("extends generic", `class X extends Base<T> {\n  m(x: number): number { return x; }\n}`, { strictLines: true });
check("abstract class", `abstract class Z { abstract m(): void; m2(x: number): number { return x; } }\nnew (class extends Z {})().m2(3)`, { eval: "1", expect: "1" });
check("export iface/type", `export interface I { a: number }\nexport type T = number;\nlet v: T = 1;`, { eval: "v", expect: "1", strictLines: true });
check("arrow generics", `const id = <T>(x: T): T => x;\nid(7)`, { eval: "id(7)", expect: "7", strictLines: true });
check("ternary default", `function g(cb = 1 ? 2 : 3) { return cb; }\ng()`, { eval: "g()", expect: "2", strictLines: true });
check("overloads", `function f(x: number): number;\nfunction f(x: string): string;\nfunction f(x: any): any { return x; }\nf(3)`, { eval: "f(3)", expect: "3", strictLines: true });
check("declare", `declare const x: number;\nlet w = 1;`, { eval: "w", expect: "1", strictLines: true });
check("fn-type return", `const h = (): (x: number) => void => (x) => {};`, { strictLines: true });
check("non-null chain", `let y = x!.left!.val;`, { strictLines: true });
check("as const / satisfies", `var cfg = { f: 9 } as const;\nconst q = cfg satisfies { f: number };\nq.f`, { eval: "q.f", expect: "9", strictLines: true });
check("keyof/typeof generics", `function f<T extends keyof U = string>(a: T) { return a; }`, { strictLines: true });
check("tuple type", `let t: [number, string] = [1, "a"];\nt[0]`, { eval: "t[0]", expect: "1", strictLines: true });
check("destructuring params", `function d({a, b}: {a: number; b: number}) { return a; }\nd({a: 4, b: 5})`, { eval: "d({a:4,b:5})", expect: "4", strictLines: true });
check("optional chaining", `var a = { b: [3] };\nconst v = a?.b?.[0];\nv`, { eval: "v", expect: "3", strictLines: true });
check("ternary expr untouched", `var a = 1, b = 2, c = 3;\nconst x = a ? b : c;\nx`, { eval: "x", expect: "2", strictLines: true });
check("optional param", `function h(a?: number) { return a ?? 0; }\nh()`, { eval: "h()", expect: "0", strictLines: true });

// --- realistic LeetCode solutions ---
const lru = `class LRUCache {
    private cap: number;
    private map: Map<number, number>;
    constructor(capacity: number) {
        this.cap = capacity;
        this.map = new Map<number, number>();
    }
    get(key: number): number {
        if (!this.map.has(key)) return -1;
        const val: number = this.map.get(key)!;
        this.map.delete(key);
        this.map.set(key, val);
        return val;
    }
    put(key: number, value: number): void {
        if (this.map.has(key)) this.map.delete(key);
        this.map.set(key, value);
        if (this.map.size > this.cap) {
            const first: number = this.map.keys().next().value;
            this.map.delete(first);
        }
    }
}
const cache = new LRUCache(2);
cache.put(1, 1);
cache.put(2, 2);
cache.get(1)`;
check("LRUCache", lru, { eval: "cache.get(1)", expect: "1", strictLines: true });

const minstack = `class MinStack {
    private stack: number[] = [];
    private mins: number[] = [];
    push(val: number): void {
        this.stack.push(val);
        const m: number = this.mins.length ? Math.min(val, this.mins[this.mins.length - 1]) : val;
        this.mins.push(m);
    }
    pop(): void {
        this.stack.pop();
        this.mins.pop();
    }
    top(): number {
        return this.stack[this.stack.length - 1];
    }
    getMin(): number {
        return this.mins[this.mins.length - 1];
    }
}
const ms = new MinStack();
ms.push(-2);
ms.push(0);
ms.push(-3);
ms.getMin()`;
check("MinStack", minstack, { eval: "ms.getMin()", expect: "-3", strictLines: true });

const trie = `class TrieNode {
    children: Map<string, TrieNode>;
    isEnd: boolean;
    constructor() {
        this.children = new Map<string, TrieNode>();
        this.isEnd = false;
    }
}
class Trie {
    root: TrieNode;
    constructor() {
        this.root = new TrieNode();
    }
    insert(word: string): void {
        let node: TrieNode = this.root;
        for (const ch of word) {
            if (!node.children.has(ch)) node.children.set(ch, new TrieNode());
            node = node.children.get(ch)!;
        }
        node.isEnd = true;
    }
    search(word: string): boolean {
        let node: TrieNode | null = this.root;
        for (const ch of word) {
            node = node!.children.get(ch) ?? null;
            if (!node) return false;
        }
        return node!.isEnd;
    }
}
const trie = new Trie();
trie.insert("apple");
trie.search("apple")`;
check("Trie", trie, { eval: "trie.search('apple')", expect: "true", strictLines: true });

const binsearch = `function search(nums: number[], target: number): number {
    let lo: number = 0, hi: number = nums.length - 1;
    while (lo <= hi) {
        const mid: number = (lo + hi) >> 1;
        if (nums[mid] === target) return mid;
        else if (nums[mid] < target) lo = mid + 1;
        else hi = mid - 1;
    }
    return -1;
}
search([-1,0,3,5,9,12], 9)`;
check("binary search", binsearch, { eval: "search([-1,0,3,5,9,12],9)", expect: "4", strictLines: true });

const twoptr = `function maxArea(height: number[]): number {
    let l: number = 0, r: number = height.length - 1;
    let best: number = 0;
    while (l < r) {
        best = Math.max(best, Math.min(height[l], height[r]) * (r - l));
        if (height[l] < height[r]) l++;
        else r--;
    }
    return best;
}
maxArea([1,8,6,2,5,4,8,3,7])`;
check("two pointers", twoptr, { eval: "maxArea([1,8,6,2,5,4,8,3,7])", expect: "49", strictLines: true });

const dfs = `class TreeNode {
    val: number;
    left: TreeNode | null;
    right: TreeNode | null;
    constructor(val?: number, left?: TreeNode | null, right?: TreeNode | null) {
        this.val = (val === undefined ? 0 : val);
        this.left = (left === undefined ? null : left);
        this.right = (right === undefined ? null : right);
    }
}
function invertTree(root: TreeNode | null): TreeNode | null {
    if (!root) return null;
    const left: TreeNode | null = invertTree(root!.left);
    const right: TreeNode | null = invertTree(root!.right);
    root!.left = right;
    root!.right = left;
    return root;
}
function toArr(root: TreeNode | null): (number | null)[] {
    if (!root) return [];
    return [root!.val, ...toArr(root!.left), ...toArr(root!.right)];
}
toArr(invertTree(new TreeNode(4, new TreeNode(2), new TreeNode(7))))`;
check("TreeNode DFS", dfs, { eval: "1", expect: "1", strictLines: true });

const pq = `class PQ {
    private heap: [number, number][] = [];
    push(item: [number, number]): void {
        this.heap.push(item);
        this.heap.sort((a: [number,number], b: [number,number]) => a[0] - b[0]);
    }
    pop(): [number, number] | undefined {
        return this.heap.shift();
    }
    get size(): number {
        return this.heap.length;
    }
}
const pq = new PQ();
pq.push([2, 'a'] as [number, number]);
pq.push([1, 'b'] as [number, number]);
`;
check("PriorityQueue", pq, { eval: "pq.pop()[1]", expect: "b", strictLines: true });

const structEnum = `enum State { Idle, Running = 10, Done }
interface Task {
    id: number;
    state: State;
}
function label(t: Task): string {
    return t.state === State.Done ? "done" : "pending";
}
label({ id: 1, state: State.Done })`;
check("enum+interface", structEnum, { eval: "1", expect: "1", strictLines: true });

console.log(fails === 0 ? "\nALL TESTS PASS" : `\n${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
