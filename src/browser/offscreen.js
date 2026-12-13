import "./registry.js";
import { SessionManager } from "./session.js";
import { UnkernelAdapter } from "./adapters/unkernel-adapter.js";
import { goWorkerAdapter } from "./adapters/go-worker-adapter.js";
import { qjsWorkerAdapter } from "./adapters/qjs-worker-adapter.js";

async function createAdapter(spec, emit) {
  if (spec.backend === "go") {
    return goWorkerAdapter(new Worker("go-worker.js", { type: "module" }), emit);
  }
  if (spec.backend === "qjs") {
    return qjsWorkerAdapter(new Worker("js-worker.js", { type: "module" }), emit, {
      isTypeScript: spec.id === "typescript",
    });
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
