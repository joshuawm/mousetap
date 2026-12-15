import "./registry.js";
import { SessionManager } from "./session.js";
import { UnkernelAdapter } from "./adapters/unkernel-adapter.js";
import { goWorkerAdapter } from "./adapters/go-worker-adapter.js";
import { qjsWorkerAdapter } from "./adapters/qjs-worker-adapter.js";
import { assertLanguageReady } from "./adapters/opfs_asset_store.js";

function resolveSpec(payload) {
  const base = globalThis.LC_LANGUAGES[payload?.language];
  if (!base) return undefined;
  if (payload?.jsBackend === "qjs" && (base.id === "javascript" || base.id === "typescript")) {
    return {
      ...base,
      backend: "qjs",
      capabilities: { ...base.capabilities, reuseAfterExit: true },
    };
  }
  return base;
}

async function createAdapter(spec, emit) {
  await assertLanguageReady(spec.id);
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
    else if (message.cmd === "disposeAll") void sessions.close();
    else void sessions.handle(message, resolveSpec(message.payload));
  });
  port.onDisconnect.addListener(() => {
    void sessions.close();
    setTimeout(connect, 200);
  });
}

if (globalThis.LC_PROFILE === "full") await import("./install_host.js");
connect();
