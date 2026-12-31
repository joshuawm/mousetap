#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// End-to-end verification of snapshot restore + step debugging for:
//   erlang, elixir, racket, scala

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { sdk, kernel as KERNEL_WASM } from "./sdk.mjs";
import { validateDVal } from "../src/protocol/dval.js";
const { createKernel, decodeSnapshot, openDistroDisk } = sdk;

const ROOT = path.resolve(import.meta.dirname, "..");
const ASSETS = path.join(ROOT, "assets");

class DaemonClient {
  constructor(tty) {
    this.tty = tty;
    this.reader = tty.output.getReader();
    this.dec = new TextDecoder();
    this.buf = "";
    this.events = [];
    this.waiters = [];
    this.closed = false;
    this.dropReplayed = true;
    this.#pump();
  }

  async #pump() {
    try {
      while (!this.closed) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buf += this.dec.decode(value, { stream: true });
        let nl;
        while ((nl = this.buf.indexOf("\n")) !== -1) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line.startsWith("{")) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (this.dropReplayed) continue;
          if (this.waiters.length > 0) {
            this.waiters.shift().resolve(ev);
          } else {
            this.events.push(ev);
          }
        }
      }
    } catch (err) {
      while (this.waiters.length > 0) {
        this.waiters.shift().reject(err);
      }
    } finally {
      this.closed = true;
      while (this.waiters.length > 0) {
        this.waiters.shift().reject(new Error("Daemon TTY EOF"));
      }
    }
  }

  async drainReplay(quietMs = 150) {
    await new Promise((r) => setTimeout(r, quietMs));
    this.events.length = 0;
  }

  async send(obj) {
    if (obj.cmd === "start") this.dropReplayed = false;
    await this.tty.write(JSON.stringify(obj) + "\n");
  }

  async nextEvent(timeoutMs = 45000) {
    if (this.events.length > 0) return this.events.shift();
    if (this.closed) throw new Error("Daemon TTY closed");
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Read timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      const entry = {
        resolve: (ev) => { clearTimeout(timer); resolve(ev); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      this.waiters.push(entry);
    });
  }

  async readUntil(eventName, timeoutMs = 45000) {
    while (true) {
      const ev = await this.nextEvent(timeoutMs);
      if (ev.event === "error") throw new Error(`Daemon error event: ${ev.message}`);
      if (ev.event === "exited" && eventName !== "exited") {
        throw new Error(`Unexpected exited while waiting for ${eventName}: ${JSON.stringify(ev)}`);
      }
      if (ev.event === eventName) return ev;
    }
  }

  async close() {
    this.closed = true;
    try { this.reader.releaseLock(); } catch {}
    try { await this.tty.close?.(); } catch {}
  }
}

const SUITES = {
  erlang: {
    distro: "lang-beam.erofs",
    snap: "snap-erlang.kwsnap.dr",
    memoryMiB: 256,
    twoSum: {
      metaData: {
        name: "twoSum",
        params: [{ name: "nums", type: "integer[]" }, { name: "target", type: "integer" }],
        return: { type: "integer[]" },
      },
      code: [
        "-spec two_sum(Nums :: [integer()], Target :: integer()) -> [integer()].",
        "two_sum(Nums, Target) ->",
        '    io:format("sum_start~n"),',
        "    two_sum(Nums, Target, 0, #{}).",
        "",
        "two_sum([N | Rest], Target, Idx, Map) ->",
        "    Diff = Target - N,",
        "    case maps:find(Diff, Map) of",
        "        {ok, J} -> [J, Idx];",
        "        error -> two_sum(Rest, Target, Idx + 1, Map#{N => Idx})",
        "    end.",
      ].join("\n"),
      testCase: "[2,7,11,15]\n9",
      bpLine: 8,
      evalExpr: "Diff",
      evalExpected: 7,
      stepExpectedLine: 10,
      expectedStdout: "sum_start",
    },
    reverseList: {
      metaData: {
        name: "reverseList",
        params: [{ name: "head", type: "ListNode" }],
        return: { type: "ListNode" },
      },
      code: [
        "reverse_list(Head) ->",
        "    rev(Head, null).",
        "rev(null, Acc) ->",
        "    Acc;",
        "rev(#list_node{val = V, next = Nxt}, Acc) ->",
        "    rev(Nxt, #list_node{val = V, next = Acc}).",
      ].join("\n"),
      testCase: "[1,2,3,4,5]",
      bpLine: 6,
      localListVar: "Nxt",
    },
    invertTree: {
      metaData: {
        name: "invertTree",
        params: [{ name: "root", type: "TreeNode" }],
        return: { type: "TreeNode" },
      },
      code: [
        "invert_tree(null) ->",
        "    null;",
        "invert_tree(#tree_node{val = V, left = L, right = R}) ->",
        "    NL = invert_tree(R),",
        "    NR = invert_tree(L),",
        "    #tree_node{val = V, left = NL, right = NR}.",
      ].join("\n"),
      testCase: "[4,2,7,1,3,6,9]",
      bpLine: 4,
    },
    badCode: "two_sum(Nums, Target -> broken.",
  },

  elixir: {
    distro: "lang-beam.erofs",
    snap: "snap-elixir.kwsnap.dr",
    memoryMiB: 256,
    twoSum: {
      metaData: {
        name: "twoSum",
        params: [{ name: "nums", type: "integer[]" }, { name: "target", type: "integer" }],
        return: { type: "integer[]" },
      },
      code: [
        "defmodule Solution do",
        "  def two_sum(nums, target) do",
        '    IO.puts("sum_start")',
        "    nums",
        "    |> Enum.with_index()",
        "    |> Enum.reduce_while(%{}, fn {n, i}, acc ->",
        "      diff = target - n",
        "      case Map.get(acc, diff) do",
        "        nil -> {:cont, Map.put(acc, n, i)}",
        "        j -> {:halt, [j, i]}",
        "      end",
        "    end)",
        "  end",
        "end",
      ].join("\n"),
      testCase: "[2,7,11,15]\n9",
      bpLine: 8,
      evalExpr: "diff",
      evalExpected: 7,
      stepExpectedLine: 7,
      expectedStdout: "sum_start",
    },
    reverseList: {
      metaData: {
        name: "reverseList",
        params: [{ name: "head", type: "ListNode" }],
        return: { type: "ListNode" },
      },
      code: [
        "defmodule Solution do",
        "  def reverse_list(head) do",
        "    do_rev(head, nil)",
        "  end",
        "  defp do_rev(nil, acc), do: acc",
        "  defp do_rev(%ListNode{val: v, next: nxt}, acc) do",
        "    do_rev(nxt, %ListNode{val: v, next: acc})",
        "  end",
        "end",
      ].join("\n"),
      testCase: "[1,2,3,4,5]",
      bpLine: 7,
      localListVar: "nxt",
    },
    invertTree: {
      metaData: {
        name: "invertTree",
        params: [{ name: "root", type: "TreeNode" }],
        return: { type: "TreeNode" },
      },
      code: [
        "defmodule Solution do",
        "  def invert_tree(nil), do: nil",
        "  def invert_tree(%TreeNode{val: v, left: l, right: r}) do",
        "    nl = invert_tree(r)",
        "    nr = invert_tree(l)",
        "    %TreeNode{val: v, left: nl, right: nr}",
        "  end",
        "end",
      ].join("\n"),
      testCase: "[4,2,7,1,3,6,9]",
      bpLine: 4,
    },
    badCode: "defmodule Solution do def broken(x do x end",
  },

  racket: {
    distro: "lang-racket.erofs",
    snap: "snap-racket.kwsnap.dr",
    memoryMiB: 256,
    twoSum: {
      metaData: {
        name: "twoSum",
        params: [{ name: "nums", type: "integer[]" }, { name: "target", type: "integer" }],
        return: { type: "integer[]" },
      },
      code: [
        "(define/contract (two-sum nums target)",
        "  (-> (listof exact-integer?) exact-integer? (listof exact-integer?))",
        '  (displayln "sum_start")',
        "  (let loop ([xs nums] [i 0] [seen (hash)])",
        "    (let* ([n (car xs)]",
        "           [diff (- target n)])",
        "      (if (hash-has-key? seen diff)",
        "          (list (hash-ref seen diff) i)",
        "          (loop (cdr xs) (+ i 1) (hash-set seen n i))))))",
      ].join("\n"),
      testCase: "[2,7,11,15]\n9",
      bpLine: 7,
      evalExpr: "diff",
      evalExpected: 7,
      stepExpectedLine: 9,
      expectedStdout: "sum_start",
    },
    reverseList: {
      metaData: {
        name: "reverseList",
        params: [{ name: "head", type: "ListNode" }],
        return: { type: "ListNode" },
      },
      code: [
        "(define/contract (reverse-list head)",
        "  (-> (or/c list-node? #f) (or/c list-node? #f))",
        "  (let loop ([cur head] [prev #f])",
        "    (if (not cur)",
        "        prev",
        "        (let ([nxt (list-node-next cur)])",
        "          (set-list-node-next! cur prev)",
        "          (loop nxt cur)))))",
      ].join("\n"),
      testCase: "[1,2,3,4,5]",
      bpLine: 7,
      localListVar: "cur",
    },
    invertTree: {
      metaData: {
        name: "invertTree",
        params: [{ name: "root", type: "TreeNode" }],
        return: { type: "TreeNode" },
      },
      code: [
        "(define/contract (invert-tree root)",
        "  (-> (or/c tree-node? #f) (or/c tree-node? #f))",
        "  (if (not root)",
        "      #f",
        "      (let ([nl (invert-tree (tree-node-right root))]",
        "            [nr (invert-tree (tree-node-left root))])",
        "        (set-tree-node-left! root nl)",
        "        (set-tree-node-right! root nr)",
        "        root)))",
      ].join("\n"),
      testCase: "[4,2,7,1,3,6,9]",
      bpLine: 7,
    },
    badCode: "(define (broken x",
  },

  scala: {
    distro: "lang-scala.erofs",
    snap: "snap-scala.kwsnap.dr",
    memoryMiB: 512,
    twoSum: {
      metaData: {
        name: "twoSum",
        params: [{ name: "nums", type: "integer[]" }, { name: "target", type: "integer" }],
        return: { type: "integer[]" },
      },
      code: [
        "object Solution {",
        "  def twoSum(nums: Array[Int], target: Int): Array[Int] = {",
        '    println("sum_start")',
        "    val map = scala.collection.mutable.HashMap[Int, Int]()",
        "    for (i <- nums.indices) {",
        "      val diff = target - nums(i)",
        "      if (map.contains(diff)) return Array(map(diff), i)",
        "      map(nums(i)) = i",
        "    }",
        "    Array()",
        "  }",
        "}",
      ].join("\n"),
      testCase: "[2,7,11,15]\n9",
      bpLine: 7,
      evalExpr: "diff",
      evalExpected: 7,
      stepExpectedLine: 8,
      expectedStdout: "sum_start",
    },
    reverseList: {
      metaData: {
        name: "reverseList",
        params: [{ name: "head", type: "ListNode" }],
        return: { type: "ListNode" },
      },
      code: [
        "object Solution {",
        "  def reverseList(head: ListNode): ListNode = {",
        "    var prev: ListNode = null",
        "    var cur = head",
        "    while (cur != null) {",
        "      val nxt = cur.next",
        "      cur.next = prev",
        "      prev = cur",
        "      cur = nxt",
        "    }",
        "    prev",
        "  }",
        "}",
      ].join("\n"),
      testCase: "[1,2,3,4,5]",
      bpLine: 7,
      localListVar: "cur",
    },
    invertTree: {
      metaData: {
        name: "invertTree",
        params: [{ name: "root", type: "TreeNode" }],
        return: { type: "TreeNode" },
      },
      code: [
        "object Solution {",
        "  def invertTree(root: TreeNode): TreeNode = {",
        "    if (root == null) return null",
        "    val nl = invertTree(root.right)",
        "    val nr = invertTree(root.left)",
        "    root.left = nl",
        "    root.right = nr",
        "    root",
        "  }",
        "}",
      ].join("\n"),
      testCase: "[4,2,7,1,3,6,9]",
      bpLine: 4,
    },
    badCode: "object Solution { def broken(x: Int): Int = ??? + }",
  },
};

const wanted = process.argv.slice(2);
const langs = wanted.length ? wanted : Object.keys(SUITES);
const kernelMod = await WebAssembly.compile(fs.readFileSync(KERNEL_WASM));

for (const lang of langs) {
  const spec = SUITES[lang];
  if (!spec) throw new Error(`Unknown language: ${lang}`);
  console.log(`\n=== Verifying ${lang} ===`);

  const distroPath = path.join(ASSETS, spec.distro);
  const snapPath = path.join(ASSETS, spec.snap);
  const tBoot0 = performance.now();
  const snap = decodeSnapshot(zlib.inflateRawSync(fs.readFileSync(snapPath)));
  const distroDisk = await openDistroDisk(distroPath);
  const diskState = distroDisk?.snapshotState?.();
  if (snap.disks?.[0] && diskState && diskState.identity === snap.disks[0].identity) {
    snap.disks[0].stamp = diskState.stamp;
  }
  const vm = await createKernel({
    kernel: kernelMod,
    distro: distroDisk,
    memoryMiB: spec.memoryMiB,
    restore: snap,
  });
  const tty = await vm.attach(snap.ttys[0].id);
  const client = new DaemonClient(tty);
  await client.drainReplay(150);
  const restoreMs = performance.now() - tBoot0;
  console.log(`  [${lang}] snapshot restored in ${restoreMs.toFixed(0)} ms`);

  try {
    // 1. Two Sum (breakpoint, locals, eval, stepOver, stdout, continue)
    const t0 = performance.now();
    await client.send({
      cmd: "start",
      metaData: spec.twoSum.metaData,
      code: spec.twoSum.code,
      testCase: spec.twoSum.testCase,
      breakpoints: [spec.twoSum.bpLine],
    });
    const stop1 = await client.readUntil("stopped", 60000);
    const firstStopMs = performance.now() - t0;
    assert.equal(stop1.line, spec.twoSum.bpLine, `${lang} twoSum bp line`);
    assert.ok(stop1.locals && typeof stop1.locals === "object", `${lang} twoSum locals`);
    assert.ok((stop1.stdout || "").includes(spec.twoSum.expectedStdout), `${lang} stdout captured: ${JSON.stringify(stop1.stdout)}`);

    await client.send({ cmd: "eval", expr: spec.twoSum.evalExpr });
    const evRes = await client.readUntil("evalResult", 15000);
    assert.equal(evRes.error ?? null, null, `${lang} eval error: ${evRes.error}`);
    assert.deepEqual(validateDVal(evRes.result), []);
    assert.equal(evRes.result.k, "int");
    assert.equal(evRes.result.v, String(spec.twoSum.evalExpected), `${lang} eval result`);

    await client.send({ cmd: "stepOver" });
    const stop2 = await client.readUntil("stopped", 15000);
    assert.equal(stop2.line, spec.twoSum.stepExpectedLine, `${lang} stepOver line`);

    await client.send({ cmd: "continue", breakpoints: [] });
    const exit1 = await client.readUntil("exited", 15000);
    assert.equal(exit1.error ?? null, null, `${lang} twoSum exit error: ${exit1.error}`);
    assert.deepEqual(exit1.returnValue, [0, 1], `${lang} twoSum returnValue`);
    console.log(`  [${lang}] Two Sum PASS (first stop ${firstStopMs.toFixed(0)} ms, eval=${evRes.result.v}, step->line ${stop2.line})`);

    // 2. Reverse Linked List (ListNode)
    await client.send({
      cmd: "start",
      metaData: spec.reverseList.metaData,
      code: spec.reverseList.code,
      testCase: spec.reverseList.testCase,
      breakpoints: [spec.reverseList.bpLine],
    });
    const revStop = await client.readUntil("stopped", 60000);
    assert.equal(revStop.line, spec.reverseList.bpLine, `${lang} reverseList bp line`);
    const listLocal = revStop.locals?.[spec.reverseList.localListVar];
    assert.deepEqual(validateDVal(listLocal), []);
    assert.equal(listLocal.k, "list", `${lang} ListNode local summary: ${JSON.stringify(revStop.locals)}`);
    const first = spec.reverseList.localListVar === "cur" ? 1 : 2;
    assert.deepEqual(listLocal.nodes.map(node => node.v), ["1", "2", "3", "4", "5"].slice(first - 1));

    await client.send({ cmd: "continue", breakpoints: [] });
    const exit2 = await client.readUntil("exited", 15000);
    assert.equal(exit2.error ?? null, null, `${lang} reverseList error: ${exit2.error}`);
    assert.deepEqual(exit2.returnValue, [5, 4, 3, 2, 1], `${lang} reverseList returnValue`);
    console.log(`  [${lang}] Reverse Linked List PASS (${listLocal.nodes.length} visible nodes)`);

    // 3. Invert Binary Tree (TreeNode + stepInto + stepOut)
    await client.send({
      cmd: "start",
      metaData: spec.invertTree.metaData,
      code: spec.invertTree.code,
      testCase: spec.invertTree.testCase,
      breakpoints: [spec.invertTree.bpLine],
    });
    const treeStop1 = await client.readUntil("stopped", 60000);
    assert.equal(treeStop1.line, spec.invertTree.bpLine, `${lang} invertTree bp line`);

    await client.send({ cmd: "stepInto", breakpoints: [] });
    const treeStopIn = await client.readUntil("stopped", 15000);
    assert.ok(treeStopIn.line >= 1, `${lang} stepInto stopped at line ${treeStopIn.line}`);

    await client.send({ cmd: "stepOut", breakpoints: [] });
    const treeExitOrStop = await client.nextEvent(15000);
    if (treeExitOrStop.event === "stopped") {
      await client.send({ cmd: "continue", breakpoints: [] });
      const exit3 = await client.readUntil("exited", 15000);
      assert.equal(exit3.error ?? null, null, `${lang} invertTree error: ${exit3.error}`);
      assert.deepEqual(exit3.returnValue, [4, 7, 2, 9, 6, 3, 1], `${lang} invertTree returnValue`);
    } else {
      assert.equal(treeExitOrStop.event, "exited");
      assert.equal(treeExitOrStop.error ?? null, null, `${lang} invertTree error: ${treeExitOrStop.error}`);
      assert.deepEqual(treeExitOrStop.returnValue, [4, 7, 2, 9, 6, 3, 1], `${lang} invertTree returnValue`);
    }
    console.log(`  [${lang}] Invert Binary Tree PASS (stepInto->line ${treeStopIn.line})`);

    // 4. Syntax/compile error + recovery
    await client.send({
      cmd: "start",
      metaData: spec.twoSum.metaData,
      code: spec.badCode,
      testCase: spec.twoSum.testCase,
      breakpoints: [],
    });
    const badExit = await client.readUntil("exited", 60000);
    assert.ok(badExit.error && String(badExit.error).length > 0, `${lang} badCode must report error`);
    console.log(`  [${lang}] Syntax/Compile Error PASS`);

    // 5. Quit while paused + subsequent start recovery
    await client.send({
      cmd: "start",
      metaData: spec.twoSum.metaData,
      code: spec.twoSum.code,
      testCase: spec.twoSum.testCase,
      breakpoints: [spec.twoSum.bpLine],
    });
    await client.readUntil("stopped", 60000);
    await client.send({ cmd: "quit" });

    // Start one final clean run without breakpoints to confirm daemon recovered
    await client.send({
      cmd: "start",
      metaData: spec.twoSum.metaData,
      code: spec.twoSum.code,
      testCase: spec.twoSum.testCase,
      breakpoints: [],
    });
    const recExit = await client.readUntil("exited", 60000);
    assert.equal(recExit.error ?? null, null, `${lang} recovery error: ${recExit.error}`);
    assert.deepEqual(recExit.returnValue, [0, 1], `${lang} recovery returnValue`);
    console.log(`  [${lang}] Quit-while-paused + Recovery PASS`);
  } finally {
    await client.close();
    try { vm.stop({ reason: "done" }); } catch {}
  }
}

console.log("\nALL VERIFICATIONS PASSED!");
process.exit(0);
