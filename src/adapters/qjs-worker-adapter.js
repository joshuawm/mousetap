// SPDX-License-Identifier: Apache-2.0
// Offscreen adapter for the QuickJS-ng WASM debugger Web Worker.

const SAB_SIZE = 256 * 1024;

export function qjsWorkerAdapter(worker, emit, { isTypeScript = false } = {}) {
  const sab = new SharedArrayBuffer(SAB_SIZE);
  const ctrl = new Int32Array(sab, 0, 2);
  const data = new Uint8Array(sab, 8);
  const enc = new TextEncoder();
  let running = false;

  const ready = new Promise((resolve, reject) => {
    const onInit = (event) => {
      const msg = event.data;
      if (msg && msg.event === "ready") {
        worker.removeEventListener("message", onInit);
        resolve();
      } else if (msg && msg.event === "error") {
        worker.removeEventListener("message", onInit);
        reject(new Error(msg.message || "QuickJS worker init failed"));
      }
    };
    worker.addEventListener("message", onInit);
    worker.postMessage({ type: "init", sab });
  });

  function sendSyncCommand(obj) {
    const bytes = enc.encode(JSON.stringify(obj));
    if (bytes.length > data.length) {
      throw new Error("Command exceeds QuickJS SharedArrayBuffer capacity");
    }
    data.set(bytes);
    Atomics.store(ctrl, 1, bytes.length);
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0, 1);
  }

  const adapter = {
    onEvent: emit,
    async init() {
      await ready;
    },
    async send(command) {
      await ready;
      if (command.cmd === "start") {
        Atomics.store(ctrl, 0, 0);
        running = true;
        worker.postMessage({ type: "start", command, isTypeScript });
        return;
      }
      if (command.cmd === "stop") {
        Atomics.store(ctrl, 0, 2);
        Atomics.notify(ctrl, 0, 1);
      } else if (running) {
        sendSyncCommand(command);
      }
    },
    async dispose() {
      running = false;
      Atomics.store(ctrl, 0, 2);
      Atomics.notify(ctrl, 0, 1);
      worker.terminate();
    },
  };

  worker.onmessage = (message) => {
    const ev = message.data;
    if (!ev || ev.event === "ready") return;
    if (ev.event === "exited" || ev.event === "cancelled" || ev.event === "error") running = false;
    adapter.onEvent(ev);
  };
  worker.onerror = (error) => {
    running = false;
    adapter.onEvent({ event: "error", message: error.message || "QuickJS worker error" });
  };

  return adapter;
}
