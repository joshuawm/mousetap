// SPDX-License-Identifier: Apache-2.0
// Offscreen Web Worker hosting QuickJS-ng WASM debugger (qjs_dbg.wasm).
import { instantiateQjsWasm } from "./adapters/qjs_wasi.js";
import { buildQjsStartPayload } from "./adapters/qjs_harness.js";

let ctrl = null;
let data = null;
let qjsPromise = null;
let cancelled = false;
let generation = 0;

function emit(event) {
  self.postMessage({ ...event, generation });
}

async function ensureQjs() {
  if (!qjsPromise) {
    qjsPromise = (async () => {
      const resp = await fetch("./vendor/qjs/qjs_dbg.wasm");
      if (!resp.ok) throw new Error(`Failed to load qjs_dbg.wasm: HTTP ${resp.status}`);
      const bytes = await resp.arrayBuffer();
      return instantiateQjsWasm(bytes, {
        onEmit: emit,
        onWaitCmd: (cap) => {
          if (!ctrl) return null;
          Atomics.wait(ctrl, 0, 0);
          const state = Atomics.load(ctrl, 0);
          if (state === 2) {
            cancelled = true;
            return null;
          }
          const len = Math.min(Atomics.load(ctrl, 1), cap);
          const copy = new Uint8Array(len);
          copy.set(data.subarray(0, len));
          if (Atomics.compareExchange(ctrl, 0, 1, 0) === 2) {
            cancelled = true;
            return null;
          }
          Atomics.notify(ctrl, 0, 1);
          return copy;
        },
      });
    })();
  }
  return qjsPromise;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (msg && msg.type === "init") {
    try {
      await ensureQjs();
      self.postMessage({ event: "ready" });
    } catch (err) {
      self.postMessage({ event: "error", message: String(err) });
    }
    return;
  }
  if (msg && msg.type === "start") {
    generation = msg.generation;
    ctrl = new Int32Array(msg.sab, 0, 2);
    data = new Uint8Array(msg.sab, 8);
    cancelled = false;
    try {
      const qjs = await ensureQjs();
      const payload = buildQjsStartPayload(msg.command, {
        isTypeScript: msg.isTypeScript,
      });
      qjs.runStart(payload);
      if (cancelled) emit({ event: "cancelled" });
    } catch (err) {
      emit({ event: "exited", returnValue: null, stdout: "", error: (err && err.message) || String(err) });
    }
  }
};
