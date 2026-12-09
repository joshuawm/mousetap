#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
//
// Builds pre-warmed unkernel VM snapshots (assets/snap-<lang>.kwsnap.gz) for
// Python, Java, C, C++, and Rust so cold start in the browser skips Linux boot,
// Python/JVM startup, and GDB initialization.
//
// Usage:
//   node --experimental-wasm-jspi scripts/build_snapshots.mjs [python java cpp rust]

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const ASSETS = path.join(ROOT, "assets");
const UNKERNEL_DIR = process.env.UNKERNEL_DIR || "/data/unkernel";
const { createKernel, decodeSnapshot, encodeSnapshot, serveWasiPrograms } = await import(
  pathToFileURL(path.join(UNKERNEL_DIR, "js/node.ts")).href
);
const KERNEL_WASM = fs.existsSync(path.join(ROOT, "extension/vendor/unkernel/unkernel.wasm"))
  ? path.join(ROOT, "extension/vendor/unkernel/unkernel.wasm")
  : path.join(UNKERNEL_DIR, "vendor/build/bundle/unkernel.wasm");

// Guest memory sizes match LeetCode's realistic problem limits (e.g. 5000x5000
// int DP tables = ~100 MB) and are mirrored by UnkernelAdapter's cold-boot
// fallback so snapshot and fallback paths behave identically. Untouched zero
// pages are omitted by encodeSnapshot(), so larger memoryMiB adds ~0 MB to the
// compressed snapshot file.
const TARGETS = {
  python: {
    distro: path.join(ASSETS, "base-thin.erofs"),
    memoryMiB: 256,
    daemonCmd: "python3 -u /opt/lc-debug/dbg_daemon.py",
    wasi: false,
    warmup: null,
  },
  java: {
    distro: path.join(ASSETS, "lang-java.erofs"),
    memoryMiB: 384,
    daemonCmd: "java -Xmx256m -XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 -cp /opt/lc-debug/java LcJavaDaemon",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-cpp.erofs"),
    memoryMiB: 256,
    daemonCmd: "python3 -u /opt/lc-debug/gdb_daemon.py",
    wasi: true,
    warmup: null,
  },
  rust: {
    distro: path.join(ASSETS, "lang-rust.erofs"),
    memoryMiB: 256,
    daemonCmd: "python3 -u /opt/lc-debug/gdb_daemon.py --lang rust",
    wasi: true,
    warmup: null,
  },
  php: {
    distro: path.join(ASSETS, "lang-php.erofs"),
    memoryMiB: 256,
    daemonCmd: "php /opt/lc-debug/php/dbg_daemon.php",
    wasi: false,
    warmup: null,
  },
  ruby: {
    distro: path.join(ASSETS, "lang-ruby.erofs"),
    memoryMiB: 256,
    daemonCmd: "ruby --disable-gems /opt/lc-debug/ruby/dbg_daemon.rb",
    wasi: false,
    warmup: null,
  },
  csharp: {
    distro: path.join(ASSETS, "lang-csharp.erofs"),
    memoryMiB: 384,
    daemonCmd: "env DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_NOLOGO=1 dotnet /opt/lc-debug/csharp/LcCSharpDaemon.dll",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-kotlin.erofs"),
    memoryMiB: 512,
    daemonCmd: "java -Xmx384m -XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 -cp /opt/lc-debug/kotlin:/opt/lc-debug/kotlin/* LcKotlinDaemon",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-dart.erofs"),
    memoryMiB: 384,
    daemonCmd: "/opt/dart/dart-sdk/bin/dartvm --enable-vm-service=0 --disable-service-auth-codes --no-dds /opt/lc-debug/dart/dbg_daemon.dart",
    wasi: false,
    // Pre-warm kernel_service, vm_platform_strong.dill, VM Service WS, and Isolate.spawnUri JIT before snapshot.
    warmup: [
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
    ],
  },
  swift: {
    distro: path.join(ASSETS, "lang-swift.erofs"),
    memoryMiB: 256,
    daemonCmd: "python3 -u /opt/lc-debug/gdb_daemon.py --lang swift",
    wasi: true,
    warmup: null,
  },
  erlang: {
    distro: path.join(ASSETS, "lang-beam.erofs"),
    memoryMiB: 256,
    daemonCmd: "erl -noshell -pa /opt/lc-debug/erlang -s lc_dbg_daemon main",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-beam.erofs"),
    memoryMiB: 256,
    daemonCmd: "elixir /opt/lc-debug/elixir/dbg_daemon.exs",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-racket.erofs"),
    memoryMiB: 256,
    daemonCmd: "/opt/racket/bin/racket /opt/lc-debug/racket/dbg_daemon.rkt",
    wasi: false,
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
    distro: path.join(ASSETS, "lang-scala.erofs"),
    memoryMiB: 512,
    daemonCmd: "java -Xmx384m -XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 -cp /opt/lc-debug/scala/classes:/opt/lc-debug/scala/* LcScalaDaemon",
    wasi: false,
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

async function buildOne(lang) {
  const spec = TARGETS[lang];
  if (!spec) throw new Error(`Unknown language: ${lang}`);
  if (!fs.existsSync(spec.distro)) {
    console.warn(`[snap:${lang}] skipping: missing ${spec.distro}`);
    return;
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
      await tty.write(JSON.stringify(w) + "\n");
      await readUntilJsonEvent(reader, dec, carry, "exited");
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
