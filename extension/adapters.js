// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Unified JSON Debug Protocol adapters:
//   - DebugAdapter (base interface)
//   - BrowserJsAdapter (zero-dependency in-browser JS stepper, MV3 CSP-safe)
//   - UnkernelAdapter (boots unkernel WASM Linux in browser & speaks JSON-line protocol to dbg_daemon.py / gdb_daemon.py)

import { JsSteppingSession } from "./js_stepper.js";
import { stripTypeScriptTypes } from "./ts_strip.js";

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
  goWasmUrl: new URL("./vendor/go/go_dbg.wasm", import.meta.url).href,
  wispUrl: "", // optional Wisp WebSocket proxy for guest networking
  pythonDaemonPath: "/opt/lc-debug/dbg_daemon.py",
  cppDaemonPath: "/opt/lc-debug/gdb_daemon.py",
  rustDaemonPath: "/opt/lc-debug/gdb_daemon.py",
};

export class UnkernelAdapter extends DebugAdapter {
  #config;
  #language;
  #vm = null;
  #wasiServer = null;
  #proc = null;
  #writer = null;
  #reader = null;
  #encoder = new TextEncoder();
  #decoder = new TextDecoder();
  #readLoopActive = false;
  #assetObjectUrls = [];

  constructor(onEvent, { language = "python", config = {} } = {}) {
    super(onEvent);
    this.#language = language;
    this.#config = { ...DEFAULT_UNKERNEL_CONFIG, ...config };
  }

  async init() {
    const { sdkUrl, kernelUrl, distroUrl, javaDistroUrl, cppDistroUrl, rustDistroUrl, wispUrl, pythonDaemonPath, cppDaemonPath, rustDaemonPath } = this.#config;
    const effectiveDistro =
      this.#language === "java"
        ? javaDistroUrl || distroUrl
        : this.#language === "cpp" || this.#language === "c"
          ? cppDistroUrl || distroUrl
          : this.#language === "rust"
            ? rustDistroUrl || distroUrl
            : distroUrl;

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
      sdk = await import(/* @vite-ignore */ sdkUrl);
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
    if (kernelUrl) await this.#requireAsset("kernel WASM", kernelUrl);
    const preparedDistro = await this.#prepareDistroAsset(effectiveDistro);

    this.emit({ event: "status", message: "Booting Linux 7.3 WASM kernel..." });
    const kernelOpts = {
      distro: preparedDistro,
      onProgress: (p) => {
        const label = typeof p === "string" ? p : p?.phase || p?.message || "Booting unkernel...";
        this.emit({ event: "status", message: label });
      },
    };
    if (kernelUrl) kernelOpts.kernel = kernelUrl;
    if (wispUrl && typeof sdk.wispBackend === "function") {
      kernelOpts.net = sdk.wispBackend(wispUrl);
    }

    this.#vm = await sdk.createKernel(kernelOpts);
    if ((this.#language === "cpp" || this.#language === "c" || this.#language === "rust") && typeof sdk.serveWasiPrograms === "function" && this.#vm.vsock) {
      this.#wasiServer = sdk.serveWasiPrograms(this.#vm.vsock);
    }

    if (this.#language === "java") {
      this.emit({ event: "status", message: "Spawning resident Java JVM daemon..." });
      this.#proc = await this.#vm.spawn(
        "java",
        ["-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1", "-cp", "/opt/lc-debug/java", "LcJavaDaemon"],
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

  async #prepareDistroAsset(url) {
    const head = await this.#requireAsset(`${this.#language} distro image`, url);
    if ((head.headers.get("accept-ranges") || "").toLowerCase().includes("bytes")) {
      return url;
    }

    this.emit({ event: "status", message: `Preparing bundled ${this.#language} distro image...` });
    let response;
    try {
      response = await fetch(url, { cache: "no-store" });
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

  async send(cmdObj) {
    if (!this.#writer) {
      this.emit({ event: "error", message: "unkernel daemon is not running." });
      return;
    }
    const line = JSON.stringify(cmdObj) + "\n";
    await this.#writer.write(this.#encoder.encode(line));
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
            if (ev.event === "ready") this.ready = true;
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
    this.#writer = null;
    this.#reader = null;
    this.#proc = null;
    this.#vm = null;
    this.ready = false;
  }
}
