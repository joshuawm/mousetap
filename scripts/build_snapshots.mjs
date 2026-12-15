#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// Builds pre-warmed unkernel VM snapshots (assets/snap-<lang>.kwsnap.gz) for
// Python, Java, C, C++, and Rust so cold start in the browser skips Linux boot,
// Python/JVM startup, and GDB initialization.
//
// Usage:
//   node --experimental-wasm-jspi scripts/build_snapshots.mjs [python java cpp rust]

import fs from "node:fs";
import path from "node:path";
import { sdk, kernel as KERNEL_WASM } from "./sdk.mjs";
import { languages } from "../src/core/registry.ts";
import zlib from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const ASSETS = path.join(ROOT, "assets");
const { createKernel, decodeSnapshot, encodeSnapshot, serveWasiPrograms } = sdk;

// Guest memory sizes match LeetCode's realistic problem limits (e.g. 5000x5000
// int DP tables = ~100 MB) and are mirrored by UnkernelAdapter's cold-boot
// fallback so snapshot and fallback paths behave identically. Untouched zero
// pages are omitted by encodeSnapshot(), so larger memoryMiB adds ~0 MB to the
// compressed snapshot file.
const fixtures = {
  python: {
    warmup: null,
  },
  java: {
    // Run one tiny compile+exec so jdk.compiler (javac) and AST instrumentor
    // classes are loaded and C1-JITted before the snapshot is taken.
    warmup: {
      cmd: "start",
      metaData: {
        name: "warmup",
        params: [{ name: "x", type: "integer" }],
        return: { type: "integer" },
      },
      code: "class Solution {\n  public int warmup(int x) {\n    return x + 1;\n  }\n}\n",
      testCase: "1",
      breakpoints: [],
    },
  },
  // Shared snapshot for both C and C++ (gdb_daemon.py switches dynamically via start.language).
  cpp: {
    warmup: null,
  },
  rust: {
    warmup: null,
  },
  php: {
    warmup: null,
  },
  ruby: {
    warmup: null,
  },
  csharp: {
    // Pre-warm Roslyn + AST rewriter in RAM before snapshot so user runs compile in ~0.85 s instead of ~25 s.
    warmup: {
      cmd: "start",
      metaData: {
        name: "Warmup",
        params: [{ name: "x", type: "integer" }],
        return: { type: "integer" },
      },
      code: "public class Solution {\n  public int Warmup(int x) {\n    return x + 1;\n  }\n}\n",
      testCase: "1",
      breakpoints: [],
    },
  },
  kotlin: {
    // Pre-warm K2JVMCompiler + pinned KotlinCoreEnvironment in RAM before snapshot (2 runs: ~133 s cold -> ~16 s warm).
    warmup: [
      {
        cmd: "start",
        metaData: {
          name: "warmup",
          params: [{ name: "x", type: "integer" }],
          return: { type: "integer" },
        },
        code: "class Solution {\n  fun warmup(x: Int): Int {\n    return x + 1\n  }\n}\n",
        testCase: "1",
        breakpoints: [],
      },
      {
        cmd: "start",
        metaData: {
          name: "warmup2",
          params: [{ name: "nums", type: "integer[]" }],
          return: { type: "integer[]" },
        },
        code: "class Solution {\n  fun warmup2(nums: IntArray): IntArray {\n    val m = HashMap<Int, Int>()\n    m[nums[0]] = 0\n    return intArrayOf(m[nums[0]]!!)\n  }\n}\n",
        testCase: "[1]",
        breakpoints: [],
      },
    ],
  },
  dart: {
    // Pre-warm kernel_service, vm_platform_strong.dill, VM Service WS, and Isolate.spawnUri JIT before snapshot.
    warmup: Array(3).fill([
      {
        cmd: "start",
        metaData: {
          name: "warmup",
          params: [{ name: "x", type: "integer" }],
          return: { type: "integer" },
        },
        code: "class Solution {\n  int warmup(int x) {\n    return x + 1;\n  }\n}\n",
        testCase: "1",
        breakpoints: [],
      },
      {
        cmd: "start",
        metaData: {
          name: "warmup2",
          params: [{ name: "nums", type: "integer[]" }],
          return: { type: "integer[]" },
        },
        code: "class Solution {\n  List<int> warmup2(List<int> nums) {\n    final m = <int, int>{};\n    m[nums[0]] = 0;\n    return [m[nums[0]]!];\n  }\n}\n",
        testCase: "[1]",
        breakpoints: [],
      },
    ]).flat(),
  },
  swift: {
    warmup: null,
  },
  erlang: {
    warmup: {
      cmd: "start",
      metaData: {
        name: "warmup",
        params: [{ name: "x", type: "integer" }],
        return: { type: "integer" },
      },
      code: "warmup(X) ->\n    X + 1.\n",
      testCase: "1",
      breakpoints: [],
    },
  },
  elixir: {
    warmup: {
      cmd: "start",
      metaData: {
        name: "warmup",
        params: [{ name: "x", type: "integer" }],
        return: { type: "integer" },
      },
      code: "defmodule Solution do\n  def warmup(x) do\n    x + 1\n  end\nend\n",
      testCase: "1",
      breakpoints: [],
    },
  },
  racket: {
    warmup: {
      cmd: "start",
      metaData: {
        name: "warmup",
        params: [{ name: "x", type: "integer" }],
        return: { type: "integer" },
      },
      code: "(define (warmup x)\n  (+ x 1))\n",
      testCase: "1",
      breakpoints: [],
    },
  },
  scala: {
    warmup: [
      {
        cmd: "start",
        metaData: {
          name: "warmup",
          params: [{ name: "x", type: "integer" }],
          return: { type: "integer" },
        },
        code: "object Solution {\n  def warmup(x: Int): Int = {\n    x + 1\n  }\n}\n",
        testCase: "1",
        breakpoints: [],
      },
      {
        cmd: "start",
        metaData: {
          name: "warmup2",
          params: [{ name: "nums", type: "integer[]" }],
          return: { type: "integer[]" },
        },
        code: "object Solution {\n  def warmup2(nums: Array[Int]): Array[Int] = {\n    val m = scala.collection.mutable.HashMap[Int, Int]()\n    m(nums(0)) = 0\n    Array(m(nums(0)))\n  }\n}\n",
        testCase: "[1]",
        breakpoints: [],
      },
    ],
  },
};

async function readUntilJsonEvent(reader, dec, carryRef, eventName) {
  while (true) {
    let nl;
    while ((nl = carryRef.buf.indexOf("\n")) !== -1) {
      const line = carryRef.buf.slice(0, nl).trim();
      carryRef.buf = carryRef.buf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.event === eventName) return obj;
      } catch {
        // ignore non-JSON lines
      }
    }
    const { value, done } = await reader.read();
    if (done) throw new Error(`EOF waiting for event "${eventName}" (tail=${carryRef.buf.slice(-200)})`);
    carryRef.buf += dec.decode(value, { stream: true });
  }
}

const TARGETS = Object.fromEntries(languages.filter(spec => spec.guest && spec.group === spec.id)
  .map(({ id, guest }) => [id, {
    distro: path.join(ASSETS, guest.image),
    memoryMiB: guest.memoryMiB,
    daemonCmd: guest.daemon.join(" "),
    warmup: fixtures[id]?.warmup,
    wasi: guest.hostModules.length > 0,
  }]));

async function buildOne(lang) {
  const spec = TARGETS[lang];
  if (!spec) throw new Error(`Unknown language: ${lang}`);
  if (!fs.existsSync(spec.distro)) {
    throw new Error(`Missing ${spec.distro}`);
  }

  const outPath = path.join(ASSETS, `snap-${lang}.kwsnap.dr`);
  const t0 = performance.now();
  console.log(`\n==> [${lang}] Booting ${path.basename(spec.distro)} (${spec.memoryMiB} MiB)...`);

  const vm = await createKernel({
    kernel: KERNEL_WASM,
    distro: spec.distro,
    memoryMiB: spec.memoryMiB,
  });
  if (spec.wasi && vm.vsock) serveWasiPrograms(vm.vsock);

  // Use raw -echo PTY so the detachable session behaves like a clean byte pipe
  // (no echo, no 4 KiB canonical line limit, no \r\n translation, stderr isolated).
  const tty = await vm.spawn(
    "sh",
    ["-c", `stty raw -echo; exec ${spec.daemonCmd} 2>/tmp/lc_daemon.err`],
    {
      detachable: true,
      detachTimeout: 3600_000,
      cols: 120,
      rows: 24,
    }
  );

  const reader = tty.output.getReader();
  const dec = new TextDecoder();
  const carry = { buf: "" };

  await readUntilJsonEvent(reader, dec, carry, "ready");
  const tReady = performance.now();
  console.log(`    [${lang}] daemon ready in ${((tReady - t0) / 1000).toFixed(2)} s`);

  if (spec.warmup) {
    const warmups = Array.isArray(spec.warmup) ? spec.warmup : [spec.warmup];
    for (const w of warmups) {
      const command = lang === "dart" ? { ...w, discardProgram: true } : w;
      await tty.write(JSON.stringify(command) + "\n");
      const result = await readUntilJsonEvent(reader, dec, carry, "exited");
      if (result.error) {
        await vm.stop();
        throw new Error(`[${lang}] warmup failed: ${result.error}`);
      }
    }
    const tWarm = performance.now();
    console.log(`    [${lang}] warmup (${warmups.length} run${warmups.length > 1 ? "s" : ""}) done in ${((tWarm - tReady) / 1000).toFixed(2)} s`);
  }

  // Let any trailing I/O settle so no bytes remain in the PTY replay buffer.
  await new Promise((r) => setTimeout(r, 150));
  reader.releaseLock();

  const snap = await vm.snapshot({ stop: true, dropCaches: true });
  if (!snap.ttys || snap.ttys.length === 0) {
    throw new Error(`[${lang}] snapshot captured 0 detachable ttys!`);
  }

  // Clear host-specific file mtime stamp on read-only distro disks so the
  // snapshot restores identically in the browser (where Blob/HTTP disks have no
  // local fs mtime, while content `identity` still verifies exact EROFS match).
  for (const d of snap.disks) {
    if (d.identity && d.identity.startsWith("distro ")) {
      delete d.stamp;
    }
  }

  const raw = encodeSnapshot(snap);
  // deflate-raw level 9 is both smaller and ~20% faster to inflate than gzip-1
  // (fewer Huffman symbols + no CRC32 pass; native DecompressionStream("deflate-raw")).
  const compressed = zlib.deflateRawSync(raw, { level: 9 });
  fs.writeFileSync(`${outPath}.tmp`, compressed);
  fs.renameSync(`${outPath}.tmp`, outPath);

  console.log(
    `    [${lang}] wrote ${path.basename(outPath)}: ${(compressed.byteLength / 1e6).toFixed(2)} MB dr (${(raw.byteLength / 1e6).toFixed(2)} MB raw)`
  );

  // Quick round-trip decode verification.
  const tr0 = performance.now();
  const decoded = decodeSnapshot(zlib.inflateRawSync(compressed));
  if (!decoded.ttys?.length) throw new Error(`[${lang}] decoded snapshot missing ttys`);
  console.log(
    `    [${lang}] verified decode in ${(performance.now() - tr0).toFixed(0)} ms (tty=${decoded.ttys[0].id.slice(0, 8)}...)`
  );
}

const wanted = process.argv.slice(2);
const langs = wanted.length ? wanted : Object.keys(TARGETS);

for (const lang of langs) {
  await buildOne(lang);
}
console.log("\nAll requested snapshots built.");
process.exit(0);
