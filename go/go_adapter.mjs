// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
// Browser & Node.js adapter for the Go WASM LeetCode debugger (Yaegi + go/ast).
// Speaks the Unified JSON Debug Protocol matching DebugAdapter in src/adapters/unkernel-adapter.js.
// MV3 CSP-safe: requires only 'wasm-unsafe-eval' (zero eval() / new Function()).

/**
 * Loads the WASM bytes from either a browser URL (fetch) or a Node.js file URL/path.
 * @param {string | URL | ArrayBuffer | Uint8Array} source
 * @returns {Promise<ArrayBuffer | Uint8Array>}
 */
async function loadWasmBytes(source) {
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    return source;
  }
  const url = source instanceof URL ? source : new URL(String(source), import.meta.url);
  if (url.protocol === "file:" && typeof process !== "undefined" && process.versions?.node) {
    const { readFile } = await import("node:fs/promises");
    return readFile(url);
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch Go debugger WASM (${resp.status} ${resp.statusText}): ${url}`);
  }
  return resp.arrayBuffer();
}

export class BrowserGoAdapter {
  #wasmUrl;
  #wasmBytes;
  #go = null;
  #bridge = null;
  #runPromise = null;
  #disposed = false;

  /**
   * @param {(ev: object) => void} onEvent
   * @param {{ wasmUrl?: string | URL, wasmBytes?: ArrayBuffer | Uint8Array }} [opts]
   */
  constructor(onEvent, { wasmUrl = new URL("./go_dbg.wasm", import.meta.url), wasmBytes = null } = {}) {
    this.onEvent = onEvent;
    this.ready = false;
    this.#wasmUrl = wasmUrl;
    this.#wasmBytes = wasmBytes;
  }

  emit(ev) {
    if (typeof this.onEvent === "function") {
      this.onEvent(ev);
    }
  }

  async init() {
    if (this.ready && this.#bridge) return;
    this.#disposed = false;

    if (typeof globalThis.Go !== "function") {
      await import("./wasm_exec.js");
    }
    if (typeof globalThis.Go !== "function") {
      throw new Error("Failed to load Go WASM runtime (wasm_exec.js)");
    }

    const bytes = this.#wasmBytes ?? (await loadWasmBytes(this.#wasmUrl));
    const go = new globalThis.Go();
    this.#go = go;

    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const bridge = {
      onEvent: (jsonStr) => {
        let ev;
        try {
          ev = JSON.parse(jsonStr);
        } catch (err) {
          this.emit({ event: "error", message: `Invalid JSON from Go WASM: ${err.message}` });
          return;
        }
        if (ev.event === "ready") {
          this.ready = true;
          resolveReady();
        }
        this.emit(ev);
      },
      send: null,
      dispose: null,
    };

    this.#bridge = bridge;
    globalThis.__lcGoDbgBridge = bridge;

    const { instance } = await WebAssembly.instantiate(bytes, go.importObject);

    this.#runPromise = go.run(instance).catch((err) => {
      if (!this.ready) rejectReady(err);
      if (!this.#disposed) {
        this.emit({ event: "error", message: `Go WASM runtime exited: ${err.message}` });
      }
    });

    await readyPromise;
  }

  async send(cmdObj) {
    if (!cmdObj || typeof cmdObj !== "object") return;
    if (!this.#bridge || typeof this.#bridge.send !== "function") {
      this.emit({ event: "error", message: "Go debugger is not initialized." });
      return;
    }
    this.#bridge.send(JSON.stringify(cmdObj));
  }

  async dispose() {
    this.#disposed = true;
    this.ready = false;
    if (this.#bridge && typeof this.#bridge.dispose === "function") {
      try {
        this.#bridge.dispose();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (this.#runPromise) {
      await this.#runPromise.catch(() => {});
      this.#runPromise = null;
    }
    if (this.#go && this.#go._scheduledTimeouts instanceof Map) {
      for (const timerId of this.#go._scheduledTimeouts.values()) {
        clearTimeout(timerId);
      }
      this.#go._scheduledTimeouts.clear();
    }
    this.#go = null;
    this.#bridge = null;
  }
}
