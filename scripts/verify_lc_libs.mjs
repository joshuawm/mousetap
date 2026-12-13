// SPDX-License-Identifier: Apache-2.0
// End-to-end verification of LeetCode preinstalled libraries across languages
// using their actual snapshots / native binaries.
// Usage: node --experimental-wasm-jspi scripts/verify_lc_libs.mjs [python c java go ...]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { kernel, sdk, root } from "./sdk.mjs";
import { languages } from "../src/core/registry.ts";

const cases = {
  python: {
    metaData: { name: "solve", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer[]" } },
    code: `class Solution:
    def solve(self, nums):
        sl = SortedList(nums)
        sl.add(4)
        return [sl[0], sl[-1], bisect_left(list(sl), 4), gcd(12, 18), int(inf > 10**9)]`,
    testCase: "[5, 1, 9]",
    expected: [1, 9, 1, 6, 1],
  },
  c: {
    metaData: { name: "solve", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer" } },
    code: `typedef struct { int key; int val; UT_hash_handle hh; } Entry;
int solve(int* nums, int numsSize) {
    Entry *tbl = NULL, *e = NULL;
    for (int i = 0; i < numsSize; i++) {
        int k = nums[i];
        HASH_FIND_INT(tbl, &k, e);
        if (!e) {
            e = (Entry*)malloc(sizeof(Entry));
            e->key = k;
            e->val = i;
            HASH_ADD_INT(tbl, key, e);
        }
    }
    int target = 9;
    HASH_FIND_INT(tbl, &target, e);
    int ans = (e ? e->val : -1) + (int)sqrt(16.0);
    return ans;
}`,
    testCase: "[5, 1, 9]",
    expected: 6,
  },
  java: {
    metaData: { name: "solve", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer" } },
    code: `class Solution {
    public int solve(int[] nums) {
        Pair<String, Integer> p = new Pair<>("sum", Arrays.stream(nums).sum());
        return p.getValue();
    }
}`,
    testCase: "[5, 1, 9]",
    expected: 15,
  },
  go: {
    metaData: { name: "solve", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer[]" } },
    code: `func solve(nums []int) []int {
    slices.Sort(nums)
    mx := slices.Max(nums)
    m1 := map[string]int{"k": 1}
    m2 := map[string]int{}
    maps.Copy(m2, m1)
    eq := 0
    if maps.Equal(m1, m2) { eq = 1 }
    b := new(big.Int).Add(big.NewInt(10), big.NewInt(5))
    return []int{nums[0], mx, eq, int(b.Int64()), utf8.RuneCountInString("猫步")}
}`,
    testCase: "[5, 1, 9]",
    expected: [1, 9, 1, 15, 2],
  },
  csharp: {
    metaData: { name: "solve", params: [{ name: "text", type: "string" }], return: { type: "integer" } },
    code: `public class Solution {
    public int Solve(string text) {
        var digits = Regex.Match(text, "[0-9]+").Value;
        return (int)(BigInteger.Parse(digits) % 10);
    }
}`,
    testCase: '"n=18446744073709551617"',
    expected: 7,
  },
  ruby: {
    metaData: { name: "solve", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer[]" } },
    code: `require "algorithms"
def solve(nums)
  h = Containers::MinHeap.new(nums)
  pq = Containers::PriorityQueue.new
  pq.push("a", 10)
  pq.push("b", 30)
  [h.min, h.pop, h.pop, pq.pop == "b" ? 1 : 0]
end`,
    testCase: "[5, 1, 9]",
    expected: [1, 1, 5, 1],
  },
};

async function launch(language) {
  if (language === "go") {
    const child = spawn(process.env.GO_DEBUG || "/tmp/lcdbg-build/go_dbg", [], { stdio: ["pipe", "pipe", "inherit"] });
    return { input: child.stdin, output: child.stdout, stop: () => child.kill() };
  }
  const { guest } = languages.find(spec => spec.id === language);
  const asset = name => readFileSync(`${root}/assets/${name}`);
  const restore = sdk.decodeSnapshot(inflateRawSync(asset(guest.snapshot)));
  const distro = await sdk.openDistroDisk(`${root}/assets/${guest.image}`);
  const disk = distro.snapshotState();
  assert.equal(restore.disks[0].identity, disk.identity);
  restore.disks[0].stamp = disk.stamp;
  const vm = await sdk.createKernel({ kernel, distro, memoryMiB: guest.memoryMiB, restore });
  const hostModules = {};
  for (const id of guest.hostModules) {
    hostModules[id] = await sdk.prepareWasiModule(inflateRawSync(asset(`${id}.wasm.dr`)));
  }
  if (guest.hostModules.length) sdk.serveWasiPrograms(vm.vsock, { hostModules });
  const tty = await vm.attach(restore.ttys[0].id);
  return { input: tty, output: Readable.fromWeb(tty.output), stop: () => vm.stop() };
}

const selected = process.argv.slice(2);
const targets = selected.length ? selected : Object.keys(cases);

for (const lang of targets) {
  const tc = cases[lang];
  assert.ok(tc, `Unknown language: ${lang}`);
  const rt = await launch(lang);
  const lines = createInterface({ input: rt.output });
  await new Promise(r => setTimeout(r, 350));
  const events = lines[Symbol.asyncIterator]();
  try {
    await rt.input.write(JSON.stringify({
      cmd: "start",
      language: lang,
      metaData: tc.metaData,
      code: tc.code,
      testCase: tc.testCase,
      breakpoints: [],
    }) + "\n");
    let exited;
    for (;;) {
      const { value, done } = await events.next();
      assert.ok(!done, `${lang}: unexpected daemon EOF`);
      if (!value.startsWith("{")) continue;
      const ev = JSON.parse(value);
      if (ev.event === "exited") { exited = ev; break; }
      if (ev.event === "error") assert.fail(`${lang}: error: ${JSON.stringify(ev)}`);
    }
    assert.equal(exited.error ?? null, null, `${lang}: ${exited.error}`);
    assert.deepEqual(exited.returnValue, tc.expected, `${lang} returnValue mismatch`);
    console.log(`${lang}: PASS (${JSON.stringify(exited.returnValue)})`);
  } finally {
    await rt.stop();
  }
}
process.exit(0);
