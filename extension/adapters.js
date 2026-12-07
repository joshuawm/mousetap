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
  kernelUrl: "http://127.0.0.1:8765/unkernel.wasm",
  distroUrl: "http://127.0.0.1:8765/base-thin.erofs",
  javaDistroUrl: "http://127.0.0.1:8765/lang-java.erofs",
  cppDistroUrl: "http://127.0.0.1:8765/lang-cpp.erofs",
  goWasmUrl: "http://127.0.0.1:8765/go_dbg.wasm",
  wispUrl: "", // optional Wisp WebSocket proxy for guest networking
  pythonDaemonPath: "/opt/lc-debug/dbg_daemon.py",
  cppDaemonPath: "/opt/lc-debug/gdb_daemon.py",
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

  constructor(onEvent, { language = "python", config = {} } = {}) {
    super(onEvent);
    this.#language = language;
    this.#config = { ...DEFAULT_UNKERNEL_CONFIG, ...config };
  }

  async init() {
    const { sdkUrl, kernelUrl, distroUrl, javaDistroUrl, cppDistroUrl, wispUrl, pythonDaemonPath, cppDaemonPath } = this.#config;
    const effectiveDistro =
      this.#language === "java"
        ? javaDistroUrl || distroUrl
        : this.#language === "cpp" || this.#language === "c"
          ? cppDistroUrl || distroUrl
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

    this.emit({ event: "status", message: "Booting Linux 7.3 WASM kernel..." });
    const kernelOpts = {
      distro: effectiveDistro,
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
    if ((this.#language === "cpp" || this.#language === "c") && typeof sdk.serveWasiPrograms === "function" && this.#vm.vsock) {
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
      const daemonPath = this.#language === "cpp" || this.#language === "c" ? cppDaemonPath : pythonDaemonPath;
      this.emit({ event: "status", message: `Spawning resident daemon: python3 -u ${daemonPath}` });
      this.#proc = await this.#vm.spawn("python3", ["-u", daemonPath], { pty: false });
    }
    this.#writer = this.#proc.stdin.getWriter();
    this.#reader = this.#proc.stdout.getReader();

    this.#startReadLoop();
    this.#drainStderr(this.#proc.stderr);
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
    this.#writer = null;
    this.#reader = null;
    this.#proc = null;
    this.#vm = null;
    this.ready = false;
  }
}
