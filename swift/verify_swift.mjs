// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// End-to-end verification of WASI Swift 6.3.3 debugging in unkernel:
//   - Restores assets/snap-swift.kwsnap.dr on assets/lang-swift.erofs (256 MiB)
//   - Serves host WASI modules via serveWasiPrograms({ hostModules }) from
//     assets/swift-frontend.wasm.dr and assets/llvm.wasm.dr (exact browser stub path)
//   - Tests: twoSum (cold compile+stop, locals, eval, stepOver, continue -> [0,1]),
//     hot-edit twoSum recompile latency, compile error user-line remapping,
//     invertTree (TreeNode), reverseList (ListNode), and [String: Int] inspection.
//
// Run:
//   node --experimental-wasm-jspi swift/verify_swift.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { sdk, kernel as KERNEL_WASM } from "../scripts/sdk.mjs";
const {
  prepareWasiModule,
  createKernel,
  decodeSnapshot,
  openDistroDisk,
  serveWasiPrograms,
} = sdk;

import { validateDVal, validateLocals } from "../src/protocol/dval.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ASSETS = path.join(ROOT, "assets");

class TtyJsonClient {
  #tty;
  #reader;
  #decoder = new TextDecoder();
  #buf = "";
  #lines = [];
  dropUntilStart = true;

  constructor(tty) {
    this.#tty = tty;
    this.#reader = tty.output.getReader();
  }

  async send(obj) {
    await this.#tty.write(JSON.stringify(obj) + "\n");
  }

  async recv() {
    while (true) {
      while (this.#lines.length === 0) {
        const { value, done } = await this.#reader.read();
        if (done) {
          if (this.#buf.trim()) {
            const last = this.#buf.trim();
            this.#buf = "";
            return JSON.parse(last);
          }
          throw new Error("Unexpected EOF from Swift daemon TTY");
        }
        this.#buf += this.#decoder.decode(value, { stream: true });
        let nl;
        while ((nl = this.#buf.indexOf("\n")) !== -1) {
          const line = this.#buf.slice(0, nl).trim();
          this.#buf = this.#buf.slice(nl + 1);
          if (line && line.startsWith("{")) {
            this.#lines.push(line);
          }
        }
      }
      const ev = JSON.parse(this.#lines.shift());
      if (ev.event === "ready") continue;
      return ev;
    }
  }

  recvWithTimeout(ms, label = "event") {
    return Promise.race([
      this.recv(),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error(`Timeout after ${ms} ms waiting for ${label}`)), ms)
      ),
    ]);
  }

  async close() {
    try {
      this.#reader.releaseLock();
    } catch {}
    try {
      await this.#tty.close?.();
    } catch {}
  }
}

const TWO_SUM_META = {
  name: "twoSum",
  params: [
    { name: "nums", type: "integer[]" },
    { name: "target", type: "integer" },
  ],
  return: { type: "integer[]" },
};

const TWO_SUM_CODE = `class Solution {
    func twoSum(_ nums: [Int], _ target: Int) -> [Int] {
        var map: [Int: Int] = [:]
        for i in 0..<nums.count {
            let diff = target - nums[i]
            if let j = map[diff] {
                return [j, i]
            }
            map[nums[i]] = i
        }
        return []
    }
}
`;

const TWO_SUM_HOT_CODE = `class Solution {
    func twoSum(_ nums: [Int], _ target: Int) -> [Int] {
        var seen: [Int: Int] = [:]
        for i in 0..<nums.count {
            let need = target - nums[i]
            if let j = seen[need] {
                return [j, i]
            }
            seen[nums[i]] = i
        }
        return []
    }
}
`;

const BROKEN_META = {
  name: "badSum",
  params: [
    { name: "nums", type: "integer[]" },
    { name: "target", type: "integer" },
  ],
  return: { type: "integer[]" },
};

const BROKEN_CODE = `class Solution {
    func badSum(_ nums: [Int], _ target: Int) -> [Int] {
        let x: Int = "oops"
        return []
    }
}
`;

const INVERT_TREE_META = {
  name: "invertTree",
  params: [{ name: "root", type: "TreeNode" }],
  return: { type: "TreeNode" },
};

const INVERT_TREE_CODE = `class Solution {
    func invertTree(_ root: TreeNode?) -> TreeNode? {
        guard let root = root else { return nil }
        let left = invertTree(root.left)
        let right = invertTree(root.right)
        root.left = right
        root.right = left
        return root
    }
}
`;

const REVERSE_LIST_META = {
  name: "reverseList",
  params: [{ name: "head", type: "ListNode" }],
  return: { type: "ListNode" },
};

const REVERSE_LIST_CODE = `class Solution {
    func reverseList(_ head: ListNode?) -> ListNode? {
        var prev: ListNode? = nil
        var curr = head
        while let node = curr {
            let next = node.next
            node.next = prev
            prev = node
            curr = next
        }
        return prev
    }
}
`;

const STR_DICT_META = {
  name: "countFreq",
  params: [{ name: "words", type: "string[]" }],
  return: { type: "integer" },
};

const STR_DICT_CODE = `class Solution {
    func countFreq(_ words: [String]) -> Int {
        var freq: [String: Int] = [:]
        for w in words {
            freq[w, default: 0] += 1
        }
        let nested = [words]
        let bits = [true, false, true]
        let large = Array(repeating: 7, count: 4097)
        let text = [String(repeating: "猫", count: 90), String(repeating: "猫", count: 2000)]
        return freq["apple"] ?? 0
    }
}
`;

async function main() {
  const erofsPath = path.join(ASSETS, "lang-swift.erofs");
  const snapPath = path.join(ASSETS, "snap-swift.kwsnap.dr");
  const swiftWasmPath = path.join(ASSETS, "swift-frontend.wasm.dr");
  const llvmWasmPath = path.join(ASSETS, "llvm.wasm.dr");

  const tCompileWasi0 = performance.now();
  const [hostSwiftFrontend, hostLlvm, kernelBytes] = await Promise.all([
    prepareWasiModule(zlib.inflateRawSync(fs.readFileSync(swiftWasmPath))),
    prepareWasiModule(zlib.inflateRawSync(fs.readFileSync(llvmWasmPath))),
    Promise.resolve(fs.readFileSync(KERNEL_WASM)),
  ]);
  const wasiCompileMs = performance.now() - tCompileWasi0;
  console.log(`[wasi] compiled swift-frontend.wasm + llvm.wasm in ${wasiCompileMs.toFixed(0)} ms`);

  const tRestore0 = performance.now();
  const snapshot = decodeSnapshot(zlib.inflateRawSync(fs.readFileSync(snapPath)));
  const distroDisk = await openDistroDisk(erofsPath);
  const diskState = distroDisk?.snapshotState?.();
  if (diskState && snapshot.disks?.[0] && diskState.identity === snapshot.disks[0].identity) {
    snapshot.disks[0].stamp = diskState.stamp;
  }

  const vm = await createKernel({
    kernel: kernelBytes,
    distro: distroDisk,
    memoryMiB: 256,
    restore: snapshot,
  });

  const wasiLogs = [];
  const wasi = serveWasiPrograms(vm.vsock, {
    log: (m) => wasiLogs.push(m),
    hostModules: { llvm: hostLlvm, "swift-frontend": hostSwiftFrontend },
  });

  const tty = await vm.attach(snapshot.ttys[0].id);
  const client = new TtyJsonClient(tty);
  const restoreMs = performance.now() - tRestore0;
  console.log(`[restore] snapshot -> ready in ${restoreMs.toFixed(0)} ms`);

  try {
    // 1. Cold twoSum compile + stop + locals + stepOver + eval + continue
    console.log("\n=== Test 1: Cold twoSum (WASI swift-frontend + ld.lld + GDB) ===");
    const t1 = performance.now();
    await client.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: TWO_SUM_CODE,
      testCase: "[2,7,11,15]\n9",
      breakpoints: [6],
    });

    const tsStop1 = await client.recvWithTimeout(120000, "twoSum stop1");
    const coldMs = performance.now() - t1;
    console.log(`  stop1 (${coldMs.toFixed(0)} ms):`, JSON.stringify(tsStop1));
    assert.equal(tsStop1.event, "stopped");
    assert.equal(tsStop1.line, 6);
    assert.equal(tsStop1.function, "twoSum");
    assert.deepEqual(validateLocals(tsStop1.locals), []);
    assert.deepEqual(tsStop1.locals.nums.items.map((x) => x.v), ["2", "7", "11", "15"]);
    assert.equal(tsStop1.locals.target.v, "9");
    assert.equal(tsStop1.locals.i.v, "0");
    assert.equal(tsStop1.locals.diff.v, "7");
    assert.equal(tsStop1.locals.map.k, "map");
    assert.equal(tsStop1.locals.map.len, 0);

    await client.send({ cmd: "eval", expr: "diff" });
    const tsEval = await client.recvWithTimeout(30000, "eval diff");
    console.log("  eval 'diff':", JSON.stringify(tsEval));
    assert.equal(tsEval.event, "evalResult");
    assert.deepEqual(validateDVal(tsEval.result), []);
    assert.equal(tsEval.result.v, "7");

    await client.send({ cmd: "stepOver" });
    const tsStep = await client.recvWithTimeout(30000, "twoSum stepOver");
    console.log("  stepOver:", JSON.stringify(tsStep));
    assert.equal(tsStep.event, "stopped");
    assert.equal(tsStep.line, 9);

    await client.send({ cmd: "continue" });
    const tsStop2 = await client.recvWithTimeout(30000, "twoSum stop2");
    console.log("  stop2 (i=1):", JSON.stringify(tsStop2));
    assert.equal(tsStop2.event, "stopped");
    assert.equal(tsStop2.line, 6);
    assert.equal(tsStop2.locals.i.v, "1");
    assert.equal(tsStop2.locals.diff.v, "2");
    assert.deepEqual(tsStop2.locals.map.entries, [[{ k: "int", v: "2" }, { k: "int", v: "0" }]]);

    await client.send({ cmd: "continue" });
    const tsExit = await client.recvWithTimeout(30000, "twoSum exit");
    console.log("  exited:", JSON.stringify(tsExit));
    assert.equal(tsExit.event, "exited");
    assert.deepEqual(tsExit.returnValue, [0, 1]);
    assert.equal(tsExit.error, null);

    // 2. Hot-edit twoSum recompile + stop latency
    console.log("\n=== Test 2: Hot-edit twoSum recompile ===");
    const t2 = performance.now();
    await client.send({
      cmd: "start",
      metaData: TWO_SUM_META,
      code: TWO_SUM_HOT_CODE,
      testCase: "[3,2,4]\n6",
      breakpoints: [6],
    });
    const hotStop = await client.recvWithTimeout(120000, "hot twoSum stop");
    const hotMs = performance.now() - t2;
    console.log(`  hot stop1 (${hotMs.toFixed(0)} ms):`, JSON.stringify(hotStop));
    assert.equal(hotStop.event, "stopped");
    assert.equal(hotStop.line, 6);
    assert.deepEqual(hotStop.locals.nums.items.map((x) => x.v), ["3", "2", "4"]);

    await client.send({ cmd: "continue" }); // i=1
    const hotStop2 = await client.recvWithTimeout(30000, "hot stop2");
    assert.equal(hotStop2.event, "stopped");
    await client.send({ cmd: "continue" }); // i=2
    const hotStop3 = await client.recvWithTimeout(30000, "hot stop3");
    assert.equal(hotStop3.event, "stopped");
    await client.send({ cmd: "continue" });
    const hotExit = await client.recvWithTimeout(30000, "hot exit");
    assert.equal(hotExit.event, "exited");
    assert.deepEqual(hotExit.returnValue, [1, 2]);

    // 3. Compile error diagnostic & user-relative line remapping
    console.log("\n=== Test 3: Compile error diagnostic & line remapping ===");
    await client.send({
      cmd: "start",
      metaData: BROKEN_META,
      code: BROKEN_CODE,
      testCase: "[1,2]\n3",
      breakpoints: [],
    });
    const errEv = await client.recvWithTimeout(60000, "compile error");
    console.log("  compile error event:", JSON.stringify(errEv));
    assert.equal(errEv.event, "exited");
    assert.equal(errEv.line, 3);
    assert.ok(errEv.error && errEv.error.includes("CompileError:"), "expected CompileError");
    assert.ok(errEv.error.includes("sol.swift:3:"), `expected sol.swift:3: in ${errEv.error}`);

    // 4. TreeNode (invertTree)
    console.log("\n=== Test 4: TreeNode (invertTree) ===");
    await client.send({
      cmd: "start",
      metaData: INVERT_TREE_META,
      code: INVERT_TREE_CODE,
      testCase: "[4,2,7,1,3,6,9]",
      breakpoints: [4],
    });
    const treeStop = await client.recvWithTimeout(120000, "invertTree stop");
    console.log("  invertTree stop1:", JSON.stringify(treeStop));
    assert.equal(treeStop.event, "stopped");
    assert.equal(treeStop.line, 4);
    assert.equal(treeStop.function, "invertTree");
    assert.deepEqual(validateLocals(treeStop.locals), []);
    assert.equal(treeStop.locals.root.k, "tree");
    assert.equal(treeStop.locals.root.val.v, "4");
    assert.deepEqual(treeStop.locals.root.nodes.map((x) => x?.v), ["4", "2", "7", "1", "3", "6", "9"]);

    let treeExit;
    do {
      await client.send({ cmd: "continue" });
      treeExit = await client.recvWithTimeout(30000, "invertTree exit");
    } while (treeExit.event === "stopped");
    console.log("  invertTree exited:", JSON.stringify(treeExit));
    assert.equal(treeExit.event, "exited");
    assert.deepEqual(treeExit.returnValue, [4, 7, 2, 9, 6, 3, 1]);

    // 5. ListNode (reverseList)
    console.log("\n=== Test 5: ListNode (reverseList) ===");
    await client.send({
      cmd: "start",
      metaData: REVERSE_LIST_META,
      code: REVERSE_LIST_CODE,
      testCase: "[1,2,3,4,5]",
      breakpoints: [6],
    });
    const listStop = await client.recvWithTimeout(120000, "reverseList stop");
    console.log("  reverseList stop1:", JSON.stringify(listStop));
    assert.equal(listStop.event, "stopped");
    assert.equal(listStop.line, 6);
    assert.equal(listStop.function, "reverseList");
    assert.deepEqual(validateLocals(listStop.locals), []);
    assert.equal(listStop.locals.head.k, "list");
    assert.equal(listStop.locals.head.val.v, "1");
    assert.deepEqual(listStop.locals.head.nodes.map((x) => x.v), ["1", "2", "3", "4", "5"]);

    let listExit;
    do {
      await client.send({ cmd: "continue" });
      listExit = await client.recvWithTimeout(30000, "reverseList exit");
    } while (listExit.event === "stopped");
    console.log("  reverseList exited:", JSON.stringify(listExit));
    assert.equal(listExit.event, "exited");
    assert.deepEqual(listExit.returnValue, [5, 4, 3, 2, 1]);

    // 6. [String: Int] inspection
    console.log("\n=== Test 6: [String: Int] dictionary inspection ===");
    const words = ["apple", "banana", "apple", ...Array.from({ length: 63 }, (_, i) => "word-" + i)];
    await client.send({
      cmd: "start",
      metaData: STR_DICT_META,
      code: STR_DICT_CODE,
      testCase: JSON.stringify(words),
      breakpoints: [11],
    });
    const dictStop = await client.recvWithTimeout(120000, "countFreq stop");
    assert.equal(dictStop.event, "stopped", dictStop.error);
    assert.equal(dictStop.line, 11);
    assert.deepEqual(validateLocals(dictStop.locals), []);
    const { freq, nested, bits, large, text } = dictStop.locals;
    assert.deepEqual(bits.items.map(item => item.v), [true, false, true]);
    assert.equal(large.len, 4097);
    assert.equal(text.items[0].v, "猫".repeat(90));
    assert.equal(text.items[1].v, "猫".repeat(256));
    assert.equal(text.items[1].trunc, true);
    async function expand(value, start) {
      assert.ok(value.ref > 0);
      await client.send({ cmd: "expand", ref: value.ref, start, count: 32, reqId: start });
      const page = await client.recvWithTimeout(30000, "collection page");
      assert.equal(page.event, "expandResult");
      assert.equal(page.reqId, start);
      assert.equal(page.value.len, value.len);
      assert.deepEqual(validateDVal(page.value), []);
      return page.value;
    }
    assert.deepEqual((await expand(large, 4096)).items.map(item => item.v), ["7"]);
    assert.deepEqual((await expand(nested.items[0], 64)).items.map(item => item.v), words.slice(64));
    assert.deepEqual(dictStop.locals.words.items.map(item => item.v), words.slice(0, 32));
    assert.equal(freq.k, "map");
    const entries = [...freq.entries, ...(await expand(freq, 32)).entries, ...(await expand(freq, 64)).entries];
    const expected = Object.fromEntries(words.map(word => [word, "1"]));
    expected.apple = "2";
    assert.equal(entries.length, 65);
    assert.deepEqual(Object.fromEntries(entries.map(([k, v]) => [k.v, v.v])), expected);

    await client.send({ cmd: "continue" });
    const dictExit = await client.recvWithTimeout(30000, "countFreq exit");
    console.log("  countFreq exited:", JSON.stringify(dictExit));
    assert.equal(dictExit.event, "exited");
    assert.equal(dictExit.returnValue, 2);

    await client.send({ cmd: "quit" });

    console.log("\n=== SUMMARY ===");
    console.log(`WASI module compile: ${wasiCompileMs.toFixed(0)} ms`);
    console.log(`Snapshot restore:    ${restoreMs.toFixed(0)} ms`);
    console.log(`Cold compile+stop:   ${coldMs.toFixed(0)} ms`);
    console.log(`Hot-edit compile+stop: ${hotMs.toFixed(0)} ms`);
    if (wasiLogs.length > 0) {
      console.log("WASI logs:", wasiLogs.join("\n"));
    }
    console.log("ALL_SWIFT_WASI_TESTS_PASSED");
  } finally {
    await client.close();
    try { wasi.close(); } catch {}
    try { await vm.stop?.(); } catch {}
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
