// SPDX-License-Identifier: Apache-2.0
// Offscreen adapter for the QuickJS-ng WASM debugger Web Worker.

const SAB_SIZE = 256 * 1024;

export function qjsWorkerAdapter(worker, emit, { isTypeScript = false } = {}) {
  const enc = new TextEncoder();
  const sab = new SharedArrayBuffer(SAB_SIZE);
  let active = null;
  let generation = 0;
  let disposed = false;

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

  function endRun() {
    if (!active) return;
    const { ctrl } = active;
    active = null;
    Atomics.store(ctrl, 0, 2);
    Atomics.notify(ctrl, 0);
  }

  async function writeCommand(run, command) {
    const { ctrl, data } = run;
    const bytes = enc.encode(JSON.stringify(command));
    if (bytes.length > data.length) {
      throw new Error("Command exceeds QuickJS SharedArrayBuffer capacity");
    }
    // The worker reads the slot synchronously while its JS event loop is
    // blocked. Wait for its acknowledgement before touching the bytes.
    while (run === active && Atomics.load(ctrl, 0) === 1) {
      if (Atomics.waitAsync) await Atomics.waitAsync(ctrl, 0, 1).value;
      else await new Promise(resolve => setTimeout(resolve, 1));
    }
    if (run !== active) return;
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
      if (disposed) return;
      if (command.cmd === "start") {
        endRun();
        // A cancelled worker may still be reading the previous run's slot.
        const slot = generation++ === 0 ? sab : new SharedArrayBuffer(SAB_SIZE);
        active = {
          ctrl: new Int32Array(slot, 0, 2),
          data: new Uint8Array(slot, 8),
          tail: Promise.resolve(),
        };
        worker.postMessage({ type: "start", command, isTypeScript, sab: slot, generation });
      } else if (command.cmd === "stop") {
        endRun();
      } else if (active) {
        const run = active;
        const write = run.tail.then(() => writeCommand(run, command));
        run.tail = write.catch(() => {});
        return write;
      }
    },
    async dispose() {
      disposed = true;
      endRun();
      worker.terminate();
    },
  };

  worker.onmessage = (message) => {
    const ev = message.data;
    if (disposed || !ev || ev.event === "ready") return;
    if (ev.generation !== undefined && ev.generation !== generation) return;
    if (ev.event === "exited" || ev.event === "cancelled" || ev.event === "error") endRun();
    adapter.onEvent(ev);
  };
  worker.onerror = (error) => {
    endRun();
    adapter.onEvent({ event: "error", message: error.message || "QuickJS worker error" });
  };

  return adapter;
}
