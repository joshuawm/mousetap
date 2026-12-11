// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Unified JSON Debug Protocol adapters:
//   - DebugAdapter (base interface)
//   - BrowserJsAdapter (zero-dependency in-browser JS stepper, MV3 CSP-safe)
//   - UnkernelAdapter (boots unkernel WASM Linux in browser & speaks JSON-line protocol to dbg_daemon.py / gdb_daemon.py)

import { JsSteppingSession } from "./js_stepper.js";
import { stripTypeScriptTypes } from "./ts_strip.js";
import { buildCallPlan } from "./problem_spec.js";

// unkernel languages whose daemon consumes problem_spec.js call plans.
const PLAN_LANGUAGES = new Set(["python", "cpp", "java"]);

// Daemons that accept a new `start` while a session is running or paused
// (they abort the old run and keep serving). For these, Stop can leave the
// VM and daemon warm instead of killing them: the next Debug click skips the
// snapshot restore and reuses the daemon's compile cache.
// python: dbg_daemon.py; c/cpp/rust/swift: gdb_daemon.py; java: LcJavaDaemon.
const RESTARTABLE_LANGUAGES = new Set(["python", "c", "cpp", "rust", "swift", "java"]);

// The Go adapter lives in extension/vendor/ (gitignored; populated by
// scripts/sync_vendor.sh), so it is imported lazily: a fresh clone without
// vendor/ still loads the side panel and can debug JS/TS, and selecting Go
// yields a clear error instead of a failed module graph.
let goAdapterModule = null;

/**
 * Dynamically import the browser Go adapter.
 * @returns {Promise<typeof import("./vendor/go/go_adapter.mjs").BrowserGoAdapter>}
 */
export async function loadGoAdapter() {
  if (!goAdapterModule) {
    try {
      goAdapterModule = await import("./vendor/go/go_adapter.mjs");
    } catch (err) {
      throw new Error(
        `Go debugging is unavailable: extension/vendor/go/go_adapter.mjs could not be loaded (${err.message}). ` +
          `Run scripts/sync_vendor.sh from the repository root to populate extension/vendor/ and reload the extension.`
      );
    }
  }
  return goAdapterModule.BrowserGoAdapter;
}

/**
 * Base interface for all debug adapters speaking the Unified JSON Debug Protocol.
 *
 * Commands:
 *   { cmd: "start", metaData, code, testCase, breakpoints }
 *   { cmd: "continue" | "stepOver" | "stepInto" | "stepOut" | "quit" }
 *   { cmd: "eval", expr }
 *
 * Events emitted via onEvent(ev):
 *   { event: "ready" }
 *   { event: "stopped", line, function, locals, stdout }
 *   { event: "evalResult", result, error? }
 *   { event: "exited", returnValue, stdout, error }
 *   { event: "error", message }
 *   { event: "status", message }   // optional UI progress event (e.g. unkernel boot)
 */
export class DebugAdapter {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.ready = false;
  }

  emit(ev) {
    if (typeof this.onEvent === "function") {
      this.onEvent(ev);
    }
  }

  async init() {
    throw new Error("DebugAdapter.init() must be implemented");
  }

  async send(_cmdObj) {
    throw new Error("DebugAdapter.send() must be implemented");
  }

  async dispose() {}
}

// ============================================================================
// BrowserJsAdapter — works out-of-the-box in any browser & MV3 Side Panel
// ============================================================================

export class BrowserJsAdapter extends DebugAdapter {
  #session = null;
  #isTypeScript = false;

  constructor(onEvent, { isTypeScript = false } = {}) {
    super(onEvent);
    this.#isTypeScript = isTypeScript;
  }

  async init() {
    this.ready = true;
    this.emit({ event: "ready" });
  }

  async send(cmdObj) {
    if (!cmdObj || typeof cmdObj !== "object") return;

    if (cmdObj.cmd === "start") {
      // Stop any previous session before starting a new one.
      if (this.#session) {
        this.#session.sendCommand({ cmd: "quit" });
        this.#session = null;
      }

      const rawCode = cmdObj.code || "";
      const code = this.#isTypeScript ? stripTypeScriptTypes(rawCode) : rawCode;
      const session = new JsSteppingSession({
        code,
        metaData: cmdObj.metaData || {},
        testCase: cmdObj.testCase || "",
        breakpoints: Array.isArray(cmdObj.breakpoints) ? cmdObj.breakpoints : [],
        onEvent: (ev) => {
          // Drop events from a session that was replaced by a newer start/quit.
          if (this.#session !== session) return;
          if (ev.event === "exited") {
            this.#session = null;
          }
          this.emit(ev);
        },
      });
      this.#session = session;
      // Kick off asynchronously so send() returns immediately like a pipe write.
      session.run();
      return;
    }

    if (cmdObj.cmd === "quit") {
      if (this.#session) {
        this.#session.sendCommand({ cmd: "quit" });
        this.#session = null;
      }
      return;
    }

    if (!this.#session) {
      if (cmdObj.cmd === "eval") {
        this.emit({ event: "evalResult", result: null, error: "No active debug session." });
      } else if (cmdObj.cmd === "expand") {
        this.emit({ event: "expandResult", reqId: cmdObj.reqId, ref: cmdObj.ref, value: null, error: "No active debug session." });
      }
      return;
    }

    this.#session.sendCommand(cmdObj);
  }

  async dispose() {
    if (this.#session) {
      this.#session.sendCommand({ cmd: "quit" });
      this.#session = null;
    }
  }
}

// ============================================================================
// UnkernelAdapter — boots unkernel WASM Linux in browser & spawns resident daemon
// ============================================================================

export const DEFAULT_UNKERNEL_CONFIG = {
  sdkUrl: "./vendor/unkernel/web.js",
  kernelUrl: "./vendor/unkernel/unkernel.wasm",
  distroUrl: "./vendor/unkernel/base-thin.erofs",
  javaDistroUrl: "./vendor/unkernel/lang-java.erofs",
  cppDistroUrl: "./vendor/unkernel/lang-cpp.erofs",
  rustDistroUrl: "./vendor/unkernel/lang-rust.erofs",
  phpDistroUrl: "./vendor/unkernel/lang-php.erofs",
  rubyDistroUrl: "./vendor/unkernel/lang-ruby.erofs",
  csharpDistroUrl: "./vendor/unkernel/lang-csharp.erofs",
  kotlinDistroUrl: "./vendor/unkernel/lang-kotlin.erofs",
  dartDistroUrl: "./vendor/unkernel/lang-dart.erofs",
  swiftDistroUrl: "./vendor/unkernel/lang-swift.erofs",
  beamDistroUrl: "./vendor/unkernel/lang-beam.erofs",
  racketDistroUrl: "./vendor/unkernel/lang-racket.erofs",
  scalaDistroUrl: "./vendor/unkernel/lang-scala.erofs",
  pythonSnapshotUrl: "./vendor/unkernel/snap-python.kwsnap.dr",
  javaSnapshotUrl: "./vendor/unkernel/snap-java.kwsnap.dr",
  cppSnapshotUrl: "./vendor/unkernel/snap-cpp.kwsnap.dr",
  rustSnapshotUrl: "./vendor/unkernel/snap-rust.kwsnap.dr",
  phpSnapshotUrl: "./vendor/unkernel/snap-php.kwsnap.dr",
  rubySnapshotUrl: "./vendor/unkernel/snap-ruby.kwsnap.dr",
  csharpSnapshotUrl: "./vendor/unkernel/snap-csharp.kwsnap.dr",
  kotlinSnapshotUrl: "./vendor/unkernel/snap-kotlin.kwsnap.dr",
  dartSnapshotUrl: "./vendor/unkernel/snap-dart.kwsnap.dr",
  swiftSnapshotUrl: "./vendor/unkernel/snap-swift.kwsnap.dr",
  erlangSnapshotUrl: "./vendor/unkernel/snap-erlang.kwsnap.dr",
  elixirSnapshotUrl: "./vendor/unkernel/snap-elixir.kwsnap.dr",
  racketSnapshotUrl: "./vendor/unkernel/snap-racket.kwsnap.dr",
  scalaSnapshotUrl: "./vendor/unkernel/snap-scala.kwsnap.dr",
  llvmWasmUrl: "./vendor/unkernel/llvm.wasm.dr",
  rustcWasmUrl: "./vendor/unkernel/rustc.wasm.dr",
  swiftFrontendWasmUrl: "./vendor/unkernel/swift-frontend.wasm.dr",
  wasiManifestUrl: "./vendor/unkernel/wasi-manifest.json",
  goWasmUrl: new URL("./vendor/go/go_dbg.wasm", import.meta.url).href,
  wispUrl: "", // optional Wisp WebSocket proxy for guest networking
  pythonDaemonPath: "/opt/lc-debug/dbg_daemon.py",
  cppDaemonPath: "/opt/lc-debug/gdb_daemon.py",
  rustDaemonPath: "/opt/lc-debug/gdb_daemon.py",
};

// Module-level caches with strict bounds so switching languages in the
// offscreen document never accumulates multiple 60-92 MB EROFS images in RAM.
const compiledKernelCache = new Map();
const sdkModuleCache = new Map();
const memoryDistroCache = new Map(); // capped at 1 active EROFS image
const compiledWasiCache = new Map(); // capped at 2 active WASI modules (llvm, rustc)
const wasiManifestCache = new Map();

const MEMORY_DISTRO_CACHE_MAX = 1;
const COMPILED_WASI_CACHE_MAX = 2;

const IS_EXTENSION_PAGE =
  typeof globalThis.location === "object" && globalThis.location?.protocol === "chrome-extension:";

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function loadWasiManifest(url) {
  if (!url) return Promise.resolve(null);
  let p = wasiManifestCache.get(url);
  if (!p) {
    p = (async () => {
      try {
        const resp = await fetch(url);
        if (!resp.ok) return null;
        return await resp.json();
      } catch {
        return null;
      }
    })();
    p.catch(() => wasiManifestCache.delete(url));
    wasiManifestCache.set(url, p);
  }
  return p;
}

function loadCompiledWasiModule(sdk, url, expectedSha256 = null) {
  if (!url) {
    return Promise.reject(new Error("Host WASI compiler URL is not configured."));
  }
  if (typeof sdk?.compileWasiModule !== "function") {
    return Promise.reject(new Error("unkernel SDK does not export compileWasiModule(). Run scripts/sync_vendor.sh."));
  }
  const cacheKey = `${url}#${expectedSha256 || ""}`;
  let p = compiledWasiCache.get(cacheKey);
  if (p) {
    // Refresh LRU order.
    compiledWasiCache.delete(cacheKey);
    compiledWasiCache.set(cacheKey, p);
    return p;
  }
  p = (async () => {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch host WASI compiler '${url}' (HTTP ${resp.status}).`);
    }
    const isCompressed = url.endsWith(".dr") || url.endsWith(".gz");
    if (isCompressed && typeof DecompressionStream !== "function") {
      throw new Error(`DecompressionStream is unavailable in this browser; cannot decompress '${url}'.`);
    }
    if (expectedSha256) {
      const drBytes = new Uint8Array(await resp.arrayBuffer());
      const actual = await sha256Hex(drBytes);
      if (actual && actual !== expectedSha256) {
        throw new Error(
          `Host WASI compiler '${url}' SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}..., got ${actual.slice(0, 12)}...). ` +
            `Rebuild the EROFS image and run scripts/sync_vendor.sh.`
        );
      }
      if (isCompressed) {
        const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
        const stream = new Blob([drBytes]).stream().pipeThrough(new DecompressionStream(fmt));
        return await sdk.compileWasiModule(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
      }
      return await sdk.compileWasiModule(drBytes);
    }
    if (isCompressed) {
      if (!resp.body) throw new Error(`Response body missing for '${url}'.`);
      const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
      const stream = resp.body.pipeThrough(new DecompressionStream(fmt));
      return await sdk.compileWasiModule(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
    }
    return await sdk.compileWasiModule(resp);
  })();
  p.catch(() => {
    if (compiledWasiCache.get(cacheKey) === p) compiledWasiCache.delete(cacheKey);
  });
  while (compiledWasiCache.size >= COMPILED_WASI_CACHE_MAX) {
    compiledWasiCache.delete(compiledWasiCache.keys().next().value);
  }
  compiledWasiCache.set(cacheKey, p);
  return p;
}

function loadSdkModule(sdkUrl) {
  let p = sdkModuleCache.get(sdkUrl);
  if (!p) {
    p = import(/* @vite-ignore */ sdkUrl);
    p.catch(() => sdkModuleCache.delete(sdkUrl));
    sdkModuleCache.set(sdkUrl, p);
  }
  return p;
}

function createMemoryBlockDevice(bytes, name) {
  return {
    size: bytes.byteLength,
    readOnly: true,
    flags: 1, // F_RO
    read(off, views) {
      let pos = off;
      for (const v of views) {
        v.set(bytes.subarray(pos, pos + v.byteLength));
        pos += v.byteLength;
      }
    },
    write() {
      throw new Error(`${name} is read-only`);
    },
    snapshotState() {
      return { name, identity: `mem size=${bytes.byteLength}`, gen: 0 };
    },
  };
}

async function loadCompiledKernel(kernelUrl) {
  if (!kernelUrl) return null;
  let p = compiledKernelCache.get(kernelUrl);
  if (!p) {
    p = (async () => {
      const resp = await fetch(kernelUrl);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching kernel WASM at '${kernelUrl}'`);
      }
      if (typeof WebAssembly.compileStreaming === "function") {
        try {
          return await WebAssembly.compileStreaming(resp.clone());
        } catch {
          // Fall through to arrayBuffer compile if MIME type is not application/wasm
        }
      }
      return await WebAssembly.compile(await resp.arrayBuffer());
    })();
    p.catch(() => compiledKernelCache.delete(kernelUrl));
    compiledKernelCache.set(kernelUrl, p);
  }
  return p;
}

// Warm-compile unkernel.wasm and pre-import the browser SDK in the background
// when running inside the extension (zero guest RAM, shaves ~350-500 ms off
// the first unkernel run).
if (typeof globalThis.location === "object" && globalThis.location?.protocol === "chrome-extension:") {
  void loadCompiledKernel(DEFAULT_UNKERNEL_CONFIG.kernelUrl).catch(() => {});
  void loadSdkModule(DEFAULT_UNKERNEL_CONFIG.sdkUrl).catch(() => {});
}

export class UnkernelAdapter extends DebugAdapter {
  #config;
  #language;
  #vm = null;
  #wasiServer = null;
  #proc = null;
  #tty = null;
  #writer = null;
  #reader = null;
  #encoder = new TextEncoder();
  #decoder = new TextDecoder();
  #readLoopActive = false;
  #dropReplayedUntilStart = false;
  #assetObjectUrls = [];

  constructor(onEvent, { language = "python", config = {} } = {}) {
    super(onEvent);
    this.#language = language;
    this.#config = { ...DEFAULT_UNKERNEL_CONFIG, ...config };
  }

  setLanguage(language) {
    if (language) this.#language = language;
  }

  /** True when Stop may keep this adapter alive (see RESTARTABLE_LANGUAGES). */
  get keepWarmOnStop() {
    return this.ready && RESTARTABLE_LANGUAGES.has(this.#language);
  }

  async init() {
    const {
      sdkUrl, kernelUrl, distroUrl,
      javaDistroUrl, cppDistroUrl, rustDistroUrl,
      phpDistroUrl, rubyDistroUrl, csharpDistroUrl, kotlinDistroUrl, dartDistroUrl, swiftDistroUrl,
      beamDistroUrl, racketDistroUrl, scalaDistroUrl,
      wispUrl, pythonDaemonPath, cppDaemonPath, rustDaemonPath,
    } = this.#config;
    const distroMap = {
      java: javaDistroUrl,
      cpp: cppDistroUrl,
      c: cppDistroUrl,
      rust: rustDistroUrl,
      php: phpDistroUrl,
      ruby: rubyDistroUrl,
      csharp: csharpDistroUrl,
      kotlin: kotlinDistroUrl,
      dart: dartDistroUrl,
      swift: swiftDistroUrl,
      erlang: beamDistroUrl,
      elixir: beamDistroUrl,
      racket: racketDistroUrl,
      scala: scalaDistroUrl,
    };
    const effectiveDistro = distroMap[this.#language] || distroUrl;

    if (!sdkUrl || !effectiveDistro) {
      const msg =
        `unkernel runtime is not configured yet for '${this.#language}'. ` +
        `Open Settings (⚙) and set the unkernel SDK URL (web.js) and Alpine distro URL (alpine.erofs), ` +
        `or switch Language to JavaScript to debug immediately in-browser.`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }

    this.emit({ event: "status", message: "Loading unkernel browser SDK..." });
    let sdk;
    try {
      sdk = await loadSdkModule(sdkUrl);
    } catch (err) {
      const msg = `Failed to import unkernel SDK from '${sdkUrl}': ${err.message}`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }

    if (typeof sdk.createKernel !== "function") {
      const msg = `Module at '${sdkUrl}' does not export createKernel().`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }

    if (typeof sdk.checkSupport === "function") {
      const support = sdk.checkSupport();
      if (support && support.ok === false) {
        const msg = `Browser missing unkernel requirement (JSPI / WebAssembly): ${support.reason || "unsupported"}`;
        this.emit({ event: "error", message: msg });
        throw new Error(msg);
      }
    }

    this.emit({ event: "status", message: "Checking bundled unkernel assets..." });
    const snapshotMap = {
      java: this.#config.javaSnapshotUrl,
      cpp: this.#config.cppSnapshotUrl,
      c: this.#config.cppSnapshotUrl,
      rust: this.#config.rustSnapshotUrl,
      php: this.#config.phpSnapshotUrl,
      ruby: this.#config.rubySnapshotUrl,
      csharp: this.#config.csharpSnapshotUrl,
      kotlin: this.#config.kotlinSnapshotUrl,
      dart: this.#config.dartSnapshotUrl,
      swift: this.#config.swiftSnapshotUrl,
      erlang: this.#config.erlangSnapshotUrl,
      elixir: this.#config.elixirSnapshotUrl,
      racket: this.#config.racketSnapshotUrl,
      scala: this.#config.scalaSnapshotUrl,
    };
    const snapshotUrl = snapshotMap[this.#language] ?? this.#config.pythonSnapshotUrl;

    const needsWasi =
      this.#language === "cpp" ||
      this.#language === "c" ||
      this.#language === "rust" ||
      this.#language === "swift";
    const wantsRust = this.#language === "rust";
    const wantsSwift = this.#language === "swift";

    const manifest = needsWasi ? await loadWasiManifest(this.#config.wasiManifestUrl) : null;
    const llvmSha = manifest?.["llvm.wasm.dr"]?.sha256 || null;
    const rustcSha = manifest?.["rustc.wasm.dr"]?.sha256 || null;
    const swiftSha = manifest?.["swift-frontend.wasm.dr"]?.sha256 || null;

    let compiledKernel, preparedDistro, snapshot, hostLlvm, hostRustc, hostSwiftFrontend;
    try {
      [compiledKernel, preparedDistro, snapshot, hostLlvm, hostRustc, hostSwiftFrontend] = await Promise.all([
        kernelUrl ? loadCompiledKernel(kernelUrl) : Promise.resolve(null),
        this.#prepareDistroAsset(sdk, effectiveDistro),
        this.#loadSnapshot(sdk, snapshotUrl),
        needsWasi ? loadCompiledWasiModule(sdk, this.#config.llvmWasmUrl, llvmSha) : Promise.resolve(null),
        wantsRust ? loadCompiledWasiModule(sdk, this.#config.rustcWasmUrl, rustcSha) : Promise.resolve(null),
        wantsSwift ? loadCompiledWasiModule(sdk, this.#config.swiftFrontendWasmUrl, swiftSha) : Promise.resolve(null),
      ]);
    } catch (err) {
      const msg = err?.message || String(err);
      this.emit({ event: "error", message: msg });
      throw err;
    }

    const wasiOpts =
      hostLlvm || hostRustc || hostSwiftFrontend
        ? {
            // Only substitute the 8-byte \0asm stubs installed in the slim EROFS
            // images; real user WASI binaries of other sizes pass through untouched.
            resolveModule: ({ name, size }) => {
              if (size !== 8) return null;
              const base = (name || "").split("/").pop() || "";
              if (hostLlvm && (base.includes("llvm") || base.includes("clang") || base.includes("ld.lld"))) {
                return hostLlvm;
              }
              if (hostRustc && base.includes("rustc")) {
                return hostRustc;
              }
              if (hostSwiftFrontend && base.includes("swift-frontend")) {
                return hostSwiftFrontend;
              }
              return null;
            },
          }
        : undefined;

    const memMap = { java: 384, csharp: 384, dart: 384, kotlin: 512, swift: 256, erlang: 256, elixir: 256, racket: 256, scala: 512 };
    const guestMemoryMiB = memMap[this.#language] || 256;
    const kernelOpts = {
      distro: preparedDistro,
      memoryMiB: guestMemoryMiB,
      onProgress: (p) => {
        const label = typeof p === "string" ? p : p?.phase || p?.message || "Booting unkernel...";
        this.emit({ event: "status", message: label });
      },
    };
    if (compiledKernel) kernelOpts.kernel = compiledKernel;
    else if (kernelUrl) kernelOpts.kernel = kernelUrl;
    if (wispUrl && typeof sdk.wispBackend === "function") {
      kernelOpts.net = sdk.wispBackend(wispUrl);
    }

    // Fast path: restore pre-warmed VM snapshot with resident daemon already running.
    if (snapshot && snapshot.ttys?.length > 0) {
      try {
        this.emit({ event: "status", message: `Restoring ${this.#language} snapshot...` });
        let restoreDistro = preparedDistro;
        if (snapshot.disks?.[0]) {
          const distroDisk =
            typeof preparedDistro === "string" && typeof sdk.openDistroDisk === "function"
              ? await sdk.openDistroDisk(preparedDistro)
              : preparedDistro;
          const diskState = distroDisk?.snapshotState?.();
          if (diskState && diskState.identity === snapshot.disks[0].identity) {
            // Content identity (erofs size + uuid + label + 64 KiB head hash)
            // matches exactly; align host-specific URL/mtime stamp so restore
            // accepts the same image served from memory/blob:/http:.
            snapshot.disks[0].stamp = diskState.stamp;
          }
          restoreDistro = distroDisk;
        }
        this.#vm = await sdk.createKernel({ ...kernelOpts, distro: restoreDistro, restore: snapshot });
        if (needsWasi && typeof sdk.serveWasiPrograms === "function" && this.#vm.vsock) {
          this.#wasiServer = sdk.serveWasiPrograms(this.#vm.vsock, wasiOpts);
        }
        this.#tty = await this.#vm.attach(snapshot.ttys[0].id);
        this.#reader = this.#tty.output.getReader();
        this.#dropReplayedUntilStart = true;
        this.ready = true;
        this.emit({ event: "ready" });
        this.#startReadLoop();
        if (wantsRust && this.#wasiServer && this.#vm) {
          // Pre-warm rustc.wasm + ld.lld WASI workers and guest EROFS rlib page
          // cache in the background while the user reads the problem, cutting
          // first-run compile+stop latency from ~5.0 s to ~2.8 s.
          void this.#vm
            .exec(
              "sh",
              [
                "-c",
                "printf 'fn main(){}\\n' > /tmp/lc_pw.rs && /opt/lc-debug/rustc-wasi /tmp/lc_pw.rs -o /tmp/lc_pw && rm -f /tmp/lc_pw.rs /tmp/lc_pw",
              ],
              { timeout: 20000 }
            )
            .catch(() => {});
        }
        if (wantsSwift && this.#wasiServer && this.#vm) {
          // Pre-warm swift-frontend.wasm + ld.lld WASI workers and guest
          // Swift module cache in the background while the user reads.
          void this.#vm
            .exec(
              "sh",
              [
                "-c",
                "printf 'print(1)\\n' > /tmp/lc_pw.swift && /opt/lc-debug/swiftc-wasi /tmp/lc_pw.swift -o /tmp/lc_pw && rm -f /tmp/lc_pw.swift /tmp/lc_pw",
              ],
              { timeout: 30000 }
            )
            .catch(() => {});
        }
        return;
      } catch (err) {
        console.warn(`[lc-debug] snapshot restore failed for ${this.#language}, falling back to cold boot:`, err);
        try { this.#wasiServer?.close?.(); } catch {}
        this.#wasiServer = null;
        try { this.#vm?.kill?.(); } catch {}
        this.#vm = null;
        this.#tty = null;
        this.#reader = null;
      }
    }

    this.emit({ event: "status", message: "Booting Linux 7.3 WASM kernel..." });
    this.#vm = await sdk.createKernel(kernelOpts);
    if (needsWasi && typeof sdk.serveWasiPrograms === "function" && this.#vm.vsock) {
      this.#wasiServer = sdk.serveWasiPrograms(this.#vm.vsock, wasiOpts);
    }

    if (this.#language === "java") {
      this.emit({ event: "status", message: "Spawning resident Java JVM daemon..." });
      this.#proc = await this.#vm.spawn(
        "java",
        ["-Xmx256m", "-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1", "-cp", "/opt/lc-debug/java", "LcJavaDaemon"],
        { pty: false }
      );
    } else if (this.#language === "kotlin") {
      this.emit({ event: "status", message: "Spawning resident Kotlin JVM daemon..." });
      this.#proc = await this.#vm.spawn(
        "java",
        ["-Xmx384m", "-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1", "-cp", "/opt/lc-debug/kotlin:/opt/lc-debug/kotlin/*", "LcKotlinDaemon"],
        { pty: false }
      );
    } else if (this.#language === "csharp") {
      this.emit({ event: "status", message: "Spawning resident C# (.NET 10) Roslyn daemon..." });
      this.#proc = await this.#vm.spawn(
        "env",
        ["DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1", "DOTNET_NOLOGO=1", "dotnet", "/opt/lc-debug/csharp/LcCSharpDaemon.dll"],
        { pty: false }
      );
    } else if (this.#language === "php") {
      this.emit({ event: "status", message: "Spawning resident PHP 8.5 daemon..." });
      this.#proc = await this.#vm.spawn("php", ["/opt/lc-debug/php/dbg_daemon.php"], { pty: false });
    } else if (this.#language === "ruby") {
      this.emit({ event: "status", message: "Spawning resident Ruby 3.4 daemon..." });
      this.#proc = await this.#vm.spawn("ruby", ["--disable-gems", "/opt/lc-debug/ruby/dbg_daemon.rb"], { pty: false });
    } else if (this.#language === "dart") {
      this.emit({ event: "status", message: "Spawning resident Dart VM Service daemon..." });
      this.#proc = await this.#vm.spawn(
        "/opt/dart/dart-sdk/bin/dartvm",
        ["--enable-vm-service=0", "--disable-service-auth-codes", "--no-dds", "/opt/lc-debug/dart/dbg_daemon.dart"],
        { pty: false }
      );
    } else if (this.#language === "swift") {
      this.emit({ event: "status", message: "Spawning resident Swift 6 GDB daemon..." });
      this.#proc = await this.#vm.spawn("python3", ["-u", "/opt/lc-debug/gdb_daemon.py", "--lang", "swift"], { pty: false });
    } else if (this.#language === "erlang") {
      this.emit({ event: "status", message: "Spawning resident Erlang/OTP BEAM daemon..." });
      this.#proc = await this.#vm.spawn("erl", ["-noshell", "-pa", "/opt/lc-debug/erlang", "-s", "lc_dbg_daemon", "main"], { pty: false });
    } else if (this.#language === "elixir") {
      this.emit({ event: "status", message: "Spawning resident Elixir BEAM daemon..." });
      this.#proc = await this.#vm.spawn("elixir", ["/opt/lc-debug/elixir/dbg_daemon.exs"], { pty: false });
    } else if (this.#language === "racket") {
      this.emit({ event: "status", message: "Spawning resident Racket 9.3 daemon..." });
      this.#proc = await this.#vm.spawn("/opt/racket/bin/racket", ["/opt/lc-debug/racket/dbg_daemon.rkt"], { pty: false });
    } else if (this.#language === "scala") {
      this.emit({ event: "status", message: "Spawning resident Scala 2.13 JVM daemon..." });
      this.#proc = await this.#vm.spawn(
        "java",
        ["-Xmx384m", "-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1", "-cp", "/opt/lc-debug/scala/classes:/opt/lc-debug/scala/*", "LcScalaDaemon"],
        { pty: false }
      );
    } else {
      const isCpp = this.#language === "cpp" || this.#language === "c";
      const isRust = this.#language === "rust";
      // C and Rust share the daemon transport but use language-specific
      // harnesses and compilers selected by --lang.
      const daemonPath = isCpp ? cppDaemonPath : isRust ? rustDaemonPath : pythonDaemonPath;
      const daemonArgs =
        this.#language === "c"
          ? ["--lang", "c"]
          : isRust
            ? ["--lang", "rust"]
            : [];
      this.emit({ event: "status", message: `Spawning resident daemon: python3 -u ${daemonPath}${daemonArgs.length ? " " + daemonArgs.join(" ") : ""}` });
      this.#proc = await this.#vm.spawn("python3", ["-u", daemonPath, ...daemonArgs], { pty: false });
    }
    this.#writer = this.#proc.stdin.getWriter();
    this.#reader = this.#proc.stdout.getReader();

    this.#startReadLoop();
    this.#drainStderr(this.#proc.stderr);
  }

  async #requireAsset(label, url) {
    let response;
    try {
      response = await fetch(url, { method: "HEAD", cache: "no-store" });
    } catch (err) {
      const msg =
        `Required unkernel ${label} is unavailable at '${url}': ${err.message}. ` +
        "Run scripts/sync_vendor.sh and reload the extension, or configure a reachable asset URL in Settings.";
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    if (!response.ok) {
      const msg =
        `Required unkernel ${label} is unavailable at '${url}' (HTTP ${response.status}). ` +
        "Run scripts/sync_vendor.sh and reload the extension, or configure a reachable asset URL in Settings.";
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    return response;
  }

  async #prepareDistroAsset(sdk, url) {
    if (memoryDistroCache.has(url)) {
      return memoryDistroCache.get(url);
    }
    // Only skip HEAD on chrome-extension:// pages (which never advertise
    // Accept-Ranges: bytes). HTTP dev servers serving ./vendor/... can still
    // use lazy Range reads instead of pulling whole EROFS images into RAM.
    const isExtensionAsset =
      typeof url === "string" &&
      (url.startsWith("chrome-extension://") || (IS_EXTENSION_PAGE && url.startsWith("./")));
    if (!isExtensionAsset) {
      const head = await this.#requireAsset(`${this.#language} distro image`, url);
      if ((head.headers.get("accept-ranges") || "").toLowerCase().includes("bytes")) {
        return url;
      }
    }

    this.emit({ event: "status", message: `Loading bundled ${this.#language} distro image...` });
    let response;
    try {
      response = await fetch(url);
    } catch (err) {
      const msg = `Failed to read bundled ${this.#language} distro image from '${url}': ${err.message}`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    if (!response.ok) {
      const msg = `Failed to read bundled ${this.#language} distro image from '${url}' (HTTP ${response.status}).`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }

    if (sdk?.DistroDisk && typeof sdk.DistroDisk.open === "function") {
      const bytes = new Uint8Array(await response.arrayBuffer());
      const memDev = createMemoryBlockDevice(bytes, url);
      const distroDisk = await sdk.DistroDisk.open(memDev, { name: url });
      while (memoryDistroCache.size >= MEMORY_DISTRO_CACHE_MAX) {
        memoryDistroCache.delete(memoryDistroCache.keys().next().value);
      }
      memoryDistroCache.set(url, distroDisk);
      return distroDisk;
    }

    const objectUrl = URL.createObjectURL(await response.blob());
    try {
      const rangeProbe = await fetch(objectUrl, { headers: { Range: "bytes=0-0" } });
      const supportsRange = rangeProbe.status === 206 && rangeProbe.headers.has("content-range");
      await rangeProbe.body?.cancel();
      if (!supportsRange) throw new Error("browser blob URLs do not support byte ranges");
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      const msg = `Bundled ${this.#language} distro image cannot provide Range reads: ${err.message}`;
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    this.#assetObjectUrls.push(objectUrl);
    return objectUrl;
  }

  async #loadSnapshot(sdk, url) {
    if (!url || typeof sdk.decodeSnapshot !== "function") return null;
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      let bytes;
      if (url.endsWith(".dr") || url.endsWith(".gz")) {
        if (typeof DecompressionStream !== "function" || !resp.body) return null;
        const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
        const ds = new DecompressionStream(fmt);
        bytes = new Uint8Array(await new Response(resp.body.pipeThrough(ds)).arrayBuffer());
      } else {
        bytes = new Uint8Array(await resp.arrayBuffer());
      }
      return sdk.decodeSnapshot(bytes);
    } catch (err) {
      console.warn(`[lc-debug] snapshot load skipped (${url}):`, err?.message || err);
      return null;
    }
  }

  async send(cmdObj) {
    if (!this.#writer && !this.#tty) {
      this.emit({ event: "error", message: "unkernel daemon is not running." });
      return;
    }
    if (cmdObj && cmdObj.cmd === "start") {
      this.#dropReplayedUntilStart = false;
    }
    let payload =
      cmdObj && cmdObj.cmd === "start" && (this.#language === "c" || this.#language === "cpp")
        ? { ...cmdObj, language: this.#language }
        : cmdObj;
    if (cmdObj && cmdObj.cmd === "start" && PLAN_LANGUAGES.has(this.#language)) {
      // Runtimes migrated to call plans get the normalized problem; older
      // daemon images ignore the extra field and use metaData as before.
      try {
        payload = { ...payload, plan: buildCallPlan(cmdObj.metaData || {}, cmdObj.testCase || "") };
      } catch (err) {
        this.emit({ event: "exited", returnValue: null, stdout: "", error: err?.message || String(err) });
        return;
      }
    }
    const line = JSON.stringify(payload) + "\n";
    if (this.#tty) {
      await this.#tty.write(line);
    } else {
      await this.#writer.write(this.#encoder.encode(line));
    }
  }

  async #startReadLoop() {
    this.#readLoopActive = true;
    let buf = "";
    try {
      while (this.#readLoopActive && this.#reader) {
        const { value, done } = await this.#reader.read();
        if (done) break;
        buf += this.#decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (this.#dropReplayedUntilStart) continue;
            if (ev.event === "ready") {
              if (this.ready) continue;
              this.ready = true;
            }
            this.emit(ev);
          } catch {
            this.emit({ event: "status", message: `[daemon] ${line}` });
          }
        }
      }
    } catch (err) {
      if (this.#readLoopActive) {
        this.emit({ event: "error", message: `Daemon stdout error: ${err.message}` });
      }
    }
  }

  async #drainStderr(stderr) {
    if (!stderr) return;
    const reader = stderr.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = dec.decode(value, { stream: true }).trim();
        if (text) {
          this.emit({ event: "status", message: `[stderr] ${text}` });
        }
      }
    } catch {
      // ignore on shutdown
    }
  }

  async dispose() {
    this.#readLoopActive = false;
    try {
      if (this.#writer) {
        await this.send({ cmd: "quit" });
        await this.#writer.close();
      } else if (this.#tty) {
        await this.send({ cmd: "quit" });
        await this.#tty.close?.();
      }
    } catch {}
    try {
      if (this.#reader) this.#reader.releaseLock();
    } catch {}
    try {
      if (this.#wasiServer) this.#wasiServer.close?.();
    } catch {}
    this.#wasiServer = null;
    try {
      if (this.#vm) this.#vm.kill();
    } catch {}
    for (const url of this.#assetObjectUrls) URL.revokeObjectURL(url);
    this.#assetObjectUrls = [];
    this.#tty = null;
    this.#writer = null;
    this.#reader = null;
    this.#proc = null;
    this.#vm = null;
    this.ready = false;
  }
}
