import "./registry.js";
import { SessionManager } from "./session.js";
import { UnkernelAdapter } from "./adapters/unkernel-adapter.js";
import { legacyFunctionCommand } from "./protocol/problem_spec.js";

async function createAdapter(spec, emit) {
  if (spec.backend === "go") {
    const worker = new Worker("go-worker.js", { type: "module" });
    worker.onmessage = message => emit(message.data);
    worker.onerror = error => emit({ event: "error", message: error.message });
    return {
      onEvent: emit,
      async init() {},
      async send(command) { worker.postMessage(legacyFunctionCommand(command)); },
      async dispose() { worker.terminate(); },
    };
  }
  return new UnkernelAdapter(emit, { language: spec.id });
}

function connect() {
  const port = chrome.runtime.connect({ name: "lc-debug-offscreen" });
  const sessions = new SessionManager(createAdapter, message => port.postMessage(message), 2);
  port.onMessage.addListener(message => {
    if (message.cmd === "disposeSession") void sessions.release(message.sessionId);
    else void sessions.handle(message, globalThis.LC_LANGUAGES[message.payload?.language]);
  });
  port.onDisconnect.addListener(() => {
    void sessions.close();
    setTimeout(connect, 200);
  });
}

connect();
