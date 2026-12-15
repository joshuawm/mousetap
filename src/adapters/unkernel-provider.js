// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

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
import { openDisk } from "./package-disk.js";
import {
  assertLanguageReady,
  loadRuntimeManifest,
  readAssetBytes,
  readAssetJson,
} from "./opfs_asset_store.js";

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

export const DEFAULT_UNKERNEL_CONFIG = {
  sdkUrl: new URL("../vendor/unkernel/web.js", import.meta.url).href,
  kernelUrl: "./vendor/unkernel/unkernel.wasm",
  wasiManifestUrl: "./vendor/unkernel/wasi-manifest.json",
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
        const manifest = await loadRuntimeManifest();
        if (manifest) {
          const json = await readAssetJson("wasi-manifest.json");
          if (json) return json;
        }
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
  if (typeof sdk?.prepareWasiModule !== "function") {
    return Promise.reject(new Error("Incompatible unkernel SDK. Rebuild the extension."));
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
    const isCompressed = url.endsWith(".dr") || url.endsWith(".gz");
    if (isCompressed && typeof DecompressionStream !== "function") {
      throw new Error(`DecompressionStream is unavailable in this browser; cannot decompress '${url}'.`);
    }
    const manifest = await loadRuntimeManifest();
    if (manifest) {
      const fileName = url.split("/").pop();
      const drBytes = await readAssetBytes(fileName);
      if (expectedSha256) {
        const actual = await sha256Hex(drBytes);
        if (actual && actual !== expectedSha256) {
          throw new Error(
            `Host WASI compiler '${fileName}' SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}..., got ${actual.slice(0, 12)}...).`
          );
        }
      }
      if (isCompressed) {
        const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
        const stream = new Blob([drBytes]).stream().pipeThrough(new DecompressionStream(fmt));
        return await sdk.prepareWasiModule(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
      }
      return await sdk.prepareWasiModule(drBytes);
    }
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch host WASI compiler '${url}' (HTTP ${resp.status}).`);
    }
    if (expectedSha256) {
      const drBytes = new Uint8Array(await resp.arrayBuffer());
      const actual = await sha256Hex(drBytes);
      if (actual && actual !== expectedSha256) {
        throw new Error(
          `Host WASI compiler '${url}' SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}..., got ${actual.slice(0, 12)}...). ` +
            `Rebuild the extension from the locked assets.`
        );
      }
      if (isCompressed) {
        const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
        const stream = new Blob([drBytes]).stream().pipeThrough(new DecompressionStream(fmt));
        return await sdk.prepareWasiModule(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
      }
      return await sdk.prepareWasiModule(drBytes);
    }
    if (isCompressed) {
      if (!resp.body) throw new Error(`Response body missing for '${url}'.`);
      const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
      const stream = resp.body.pipeThrough(new DecompressionStream(fmt));
      return await sdk.prepareWasiModule(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
    }
    return await sdk.prepareWasiModule(resp);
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
      const manifest = await loadRuntimeManifest();
      if (manifest) {
        const bytes = await readAssetBytes("unkernel.wasm");
        return await WebAssembly.compile(bytes);
      }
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

export class UnkernelProvider extends DebugAdapter {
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
  #assetObjectUrls = [];

  constructor(onEvent, { language }) {
    super(onEvent);
    this.#language = language;
  }

  async init() {
    await assertLanguageReady(this.#language);
    const { sdkUrl, kernelUrl, wasiManifestUrl } = DEFAULT_UNKERNEL_CONFIG;
    const spec = globalThis.LC_LANGUAGES[this.#language].guest;
    const asset = name => `./vendor/unkernel/${name}`;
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
    const needsWasi = spec.hostModules.length > 0;
    const wantsRust = spec.hostModules.includes("rustc");
    const wantsSwift = spec.hostModules.includes("swift-frontend");
    const manifest = needsWasi ? await loadWasiManifest(wasiManifestUrl) : null;
    const hostModules = Object.fromEntries(spec.hostModules.map(id => {
      const file = `${id}.wasm.dr`;
      const hash = manifest?.[file]?.sha256;
      if (!hash) throw new Error(`Missing compiler checksum: ${file}`);
      return [id, loadCompiledWasiModule(sdk, asset(file), hash)];
    }));
    const wasiOpts = { hostModules };
    const [compiledKernel, preparedDistro, snapshot] = await Promise.all([
      loadCompiledKernel(kernelUrl),
      this.#prepareDistroAsset(sdk, asset(spec.image)),
      this.#loadSnapshot(sdk, asset(spec.snapshot)),
      ...Object.values(hostModules),
    ]);
    const kernelOpts = {
      distro: preparedDistro,
      memoryMiB: spec.memoryMiB,
      onProgress: (p) => {
        const label = typeof p === "string" ? p : p?.phase || p?.message || "Booting unkernel...";
        this.emit({ event: "status", message: label });
      },
    };
    kernelOpts.kernel = compiledKernel;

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
        this.#tty = await this.#vm.attach(snapshot.ttys[0].id, { replay: false });
        this.#reader = this.#tty.output.getReader();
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
        try { await this.#vm?.stop(); } catch {}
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

    const [command, ...args] = spec.daemon;
    this.#proc = await this.#vm.spawn(command, args, { pty: false });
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
        "Rebuild the extension from the locked assets.";
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    if (!response.ok) {
      const msg =
        `Required unkernel ${label} is unavailable at '${url}' (HTTP ${response.status}). ` +
        "Rebuild the extension from the locked assets.";
      this.emit({ event: "error", message: msg });
      throw new Error(msg);
    }
    return response;
  }

  async #prepareDistroAsset(sdk, url) {
    if (memoryDistroCache.has(url)) {
      return memoryDistroCache.get(url);
    }
    const manifest = await loadRuntimeManifest();
    if (manifest) {
      const fileName = url.split("/").pop();
      this.emit({ event: "status", message: `Loading ${this.#language} distro image...` });
      const bytes = await readAssetBytes(fileName);
      if (sdk?.DistroDisk && typeof sdk.DistroDisk.open === "function") {
        const memDev = createMemoryBlockDevice(bytes, fileName);
        const distroDisk = await sdk.DistroDisk.open(memDev, { name: fileName });
        while (memoryDistroCache.size >= MEMORY_DISTRO_CACHE_MAX) {
          memoryDistroCache.delete(memoryDistroCache.keys().next().value);
        }
        memoryDistroCache.set(url, distroDisk);
        return distroDisk;
      }
      throw new Error("unkernel SDK DistroDisk.open is unavailable.");
    }
    if (url.endsWith(".erofs.json")) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Missing disk index: ${url}`);
      const device = await openDisk(await response.json(), async file => {
        const part = await fetch(new URL(file, response.url));
        if (!part.ok) throw new Error(`Missing disk package: ${file}`);
        return new Uint8Array(await part.arrayBuffer());
      });
      const disk = await sdk.DistroDisk.open(device, { name: url.slice(0, -5) });
      memoryDistroCache.clear();
      memoryDistroCache.set(url, disk);
      return disk;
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
      const manifest = await loadRuntimeManifest();
      if (manifest) {
        const fileName = url.split("/").pop();
        const raw = await readAssetBytes(fileName);
        let bytes;
        if (url.endsWith(".dr") || url.endsWith(".gz")) {
          if (typeof DecompressionStream !== "function") return null;
          const fmt = url.endsWith(".dr") ? "deflate-raw" : "gzip";
          const ds = new DecompressionStream(fmt);
          const stream = new Blob([raw]).stream().pipeThrough(ds);
          bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        } else {
          bytes = raw;
        }
        return sdk.decodeSnapshot(bytes);
      }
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

  async write(payload) {
    if (!this.#writer && !this.#tty) {
      this.emit({ event: "error", message: "unkernel daemon is not running." });
      return;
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
        if (done) {
          if (this.#readLoopActive) this.emit({ event: "error", message: "Guest daemon disconnected." });
          break;
        }
        buf += this.#decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev?.event === "evalResult" && !Object.hasOwn(ev, "result") && Object.hasOwn(ev, "value")) {
              ev.result = ev.value;
            }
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
      if (this.#reader) this.#reader.releaseLock();
    } catch {}
    try {
      if (this.#wasiServer) this.#wasiServer.close?.();
    } catch {}
    this.#wasiServer = null;
    try {
      if (this.#vm) await this.#vm.stop();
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
