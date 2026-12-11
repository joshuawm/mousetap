// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// MV3 background service worker:
//   1. Opens the Side Panel fallback when the extension icon is clicked.
//   2. Routes native in-page debug sessions ("lc-debug-native" ports) between:
//      - CdpJsAdapter (runs directly here using chrome.debugger for native V8 JS/TS)
//      - Offscreen Document ("lc-debug-offscreen" port) hosting unkernel WASM Linux,
//        Go WASM, and the pure-JS interpreter inside a COOP/COEP extension context.

import { CdpJsAdapter } from "./cdp_adapter.js";

// ============================================================================
// Side Panel fallback
// ============================================================================

async function enableActionSidePanel() {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn("[lc-debug] setPanelBehavior failed:", err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  enableActionSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  enableActionSidePanel();
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.id != null && chrome.sidePanel?.open) {
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
    } catch (err) {
      console.warn("[lc-debug] sidePanel.open failed:", err);
    }
  }
});

// ============================================================================
// Offscreen Document lifecycle
// ============================================================================

let offscreenPort = null;
let offscreenWaiters = [];
let creatingOffscreen = null;

function resolveOffscreenWaiters(port) {
  const list = offscreenWaiters;
  offscreenWaiters = [];
  for (const w of list) w.resolve(port);
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")],
    });
    return contexts.length > 0;
  }
  if (chrome.offscreen?.hasDocument) {
    return await chrome.offscreen.hasDocument();
  }
  return false;
}

async function ensureOffscreenPort() {
  if (offscreenPort) return offscreenPort;

  const waitForPort = () =>
    new Promise((resolve, reject) => {
      if (offscreenPort) {
        resolve(offscreenPort);
        return;
      }
      const timer = setTimeout(() => {
        offscreenWaiters = offscreenWaiters.filter((w) => w.resolve !== wrappedResolve);
        reject(new Error("Offscreen runtime timed out while starting."));
      }, 10000);
      const wrappedResolve = (p) => {
        clearTimeout(timer);
        resolve(p);
      };
      offscreenWaiters.push({ resolve: wrappedResolve, reject });
    });

  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      const exists = await hasOffscreenDocument();
      if (!exists) {
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: [chrome.offscreen.Reason?.WORKERS || "WORKERS"],
          justification: "Run unkernel WASM Linux, Go WASM, and JS interpreter debuggers in an isolated extension context.",
        });
      }
    })().finally(() => {
      creatingOffscreen = null;
    });
  }

  await creatingOffscreen;
  return await waitForPort();
}

// ============================================================================
// Native In-Page Debug Session Router
// ============================================================================

// sessionId -> { port, backend: 'cdp'|'offscreen'|null, cdpAdapter, cdpKey, gen, reusedStart }
const nativeSessions = new Map();
let nextSessionSeq = 1;

// One session id per tab, stable across reconnects. MV3 stops this worker
// after ~30 s idle, which drops the page's port; the page reconnects on the
// next click. A stable id lets the offscreen document hand that reconnect the
// warm runtime it still holds instead of booting a new VM.
function nativeSessionId(port) {
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return `sess-${nextSessionSeq++}`;
  const frameId = port.sender?.frameId || 0;
  return frameId ? `tab-${tabId}-f${frameId}` : `tab-${tabId}`;
}

function sendToClient(session, msg) {
  if (!session?.port) return;
  try {
    session.port.postMessage(msg);
  } catch {}
}

async function debuggerPermissionGranted() {
  try {
    return await chrome.permissions.contains({ permissions: ["debugger"] });
  } catch {
    return false;
  }
}

async function shouldUseCdp(language, jsEngine) {
  if (language !== "javascript" && language !== "typescript") return false;
  if (jsEngine === "interp") return false;
  if (jsEngine === "cdp") return true;
  // "auto": use native V8 CDP when debugger permission is granted.
  return await debuggerPermissionGranted();
}

async function disposeCdp(session) {
  if (!session.cdpAdapter) return;
  const dying = session.cdpAdapter;
  dying.sessionGen = -1;
  session.cdpAdapter = null;
  session.cdpKey = "";
  try {
    await dying.send({ cmd: "quit" });
  } catch {}
  dying.dispose().catch(() => {});
}

async function ensureCdpAdapter(session, language) {
  const key = language === "typescript" ? "ts-cdp" : "js-cdp";
  if (session.cdpAdapter && session.cdpKey === key && session.cdpAdapter.ready && session.cdpAdapter.sessionGen !== -1) {
    session.cdpAdapter.sessionGen = session.gen;
    session.reusedStart = true;
    return session.cdpAdapter;
  }

  await disposeCdp(session);

  const gen = session.gen;
  session.reusedStart = false;
  let adapterRef = null;
  const onEvent = (ev) => {
    const evGen = adapterRef ? adapterRef.sessionGen : gen;
    if (evGen !== session.gen) return;
    if (session.reusedStart && ev.event !== "status") {
      const interrupted = ev.event === "exited" && ev.error === "Stopped by user";
      if (ev.event !== "ready") session.reusedStart = false;
      if (interrupted) return;
    }
    sendToClient(session, { type: "EVENT", gen: session.gen, event: ev });
  };

  const adapter = new CdpJsAdapter(onEvent, { isTypeScript: language === "typescript" });
  adapter.sessionGen = gen;
  adapterRef = adapter;
  session.cdpAdapter = adapter;
  session.cdpKey = key;
  await adapter.init();
  return adapter;
}

async function handleClientMessage(session, msg) {
  if (!msg || typeof msg !== "object") return;
  const { cmd, payload } = msg;

  if (cmd === "start") {
    session.gen++;
    const gen = session.gen;
    const language = payload?.language || "javascript";
    const jsEngine = payload?.jsEngine || "auto";
    const useCdp = await shouldUseCdp(language, jsEngine);

    if (gen !== session.gen) return;

    if (useCdp) {
      // Stop any previous offscreen run for this session.
      if (session.backend === "offscreen" && offscreenPort) {
        try {
          offscreenPort.postMessage({ type: "CMD", sessionId: session.id, cmd: "quit" });
        } catch {}
      }
      session.backend = "cdp";
      sendToClient(session, {
        type: "RUNTIME_INFO",
        runtime: language === "typescript" ? "BrowserTS (Native CDP)" : "BrowserJS (Native CDP)",
      });
      try {
        const adapter = await ensureCdpAdapter(session, language);
        if (gen !== session.gen) return;
        await adapter.send({
          cmd: "start",
          metaData: payload?.metaData || {},
          code: payload?.code || "",
          testCase: payload?.testCase || "",
          breakpoints: Array.isArray(payload?.breakpoints) ? payload.breakpoints : [],
        });
      } catch (err) {
        if (gen === session.gen) {
          sendToClient(session, {
            type: "EVENT",
            gen,
            event: { event: "error", message: err?.message || String(err) },
          });
        }
      }
      return;
    }

    // Offscreen backend (JS/TS interp, Go WASM, unkernel Python/Java/C++/C/Rust)
    await disposeCdp(session);
    session.backend = "offscreen";
    const runtimeLabel =
      language === "javascript"
        ? "BrowserJS"
        : language === "typescript"
          ? "BrowserTS"
          : language === "go"
            ? "BrowserGo (WASM)"
            : `unkernel (${language})`;
    sendToClient(session, { type: "RUNTIME_INFO", runtime: runtimeLabel });

    try {
      const oPort = await ensureOffscreenPort();
      if (gen !== session.gen) return;
      oPort.postMessage({
        type: "CMD",
        sessionId: session.id,
        cmd: "start",
        payload: {
          language,
          metaData: payload?.metaData || {},
          code: payload?.code || "",
          testCase: payload?.testCase || "",
          breakpoints: Array.isArray(payload?.breakpoints) ? payload.breakpoints : [],
          config: payload?.config || null,
        },
      });
    } catch (err) {
      if (gen === session.gen) {
        sendToClient(session, {
          type: "EVENT",
          gen,
          event: { event: "error", message: err?.message || String(err) },
        });
      }
    }
    return;
  }

  if (cmd === "quit") {
    session.gen++;
    if (session.backend === "cdp") {
      await disposeCdp(session);
    } else if (session.backend === "offscreen" && offscreenPort) {
      try {
        offscreenPort.postMessage({ type: "CMD", sessionId: session.id, cmd: "quit" });
      } catch {}
    }
    return;
  }

  // Step / continue / eval / setBreakpoints
  if (session.backend === "cdp") {
    if (!session.cdpAdapter) {
      if (cmd === "eval") {
        sendToClient(session, {
          type: "EVENT",
          gen: session.gen,
          event: { event: "evalResult", result: null, error: "No active debug session." },
        });
      } else if (cmd === "expand") {
        sendToClient(session, {
          type: "EVENT",
          gen: session.gen,
          event: { event: "expandResult", reqId: payload?.reqId, ref: payload?.ref, value: null, error: "No active debug session." },
        });
      }
      return;
    }
    await session.cdpAdapter.send({ cmd, ...(payload || {}) });
    return;
  }

  if (session.backend === "offscreen") {
    if (!offscreenPort) {
      if (cmd === "eval") {
        sendToClient(session, {
          type: "EVENT",
          gen: session.gen,
          event: { event: "evalResult", result: null, error: "Offscreen runtime is not running." },
        });
      } else if (cmd === "expand") {
        sendToClient(session, {
          type: "EVENT",
          gen: session.gen,
          event: { event: "expandResult", reqId: payload?.reqId, ref: payload?.ref, value: null, error: "Offscreen runtime is not running." },
        });
      }
      return;
    }
    offscreenPort.postMessage({
      type: "CMD",
      sessionId: session.id,
      cmd,
      payload: payload || {},
    });
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "lc-debug-offscreen") {
    offscreenPort = port;
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "OFFSCREEN_READY") {
        resolveOffscreenWaiters(port);
        return;
      }
      if (msg.type === "ADAPTER_EVENT") {
        const session = nativeSessions.get(msg.sessionId);
        if (session && session.backend === "offscreen") {
          sendToClient(session, {
            type: "EVENT",
            gen: session.gen,
            event: msg.event,
          });
        }
      }
    });
    port.onDisconnect.addListener(() => {
      if (offscreenPort === port) offscreenPort = null;
    });
    resolveOffscreenWaiters(port);
    return;
  }

  if (port.name === "lc-debug-native") {
    const id = nativeSessionId(port);
    const previous = nativeSessions.get(id);
    if (previous) {
      // Same tab reconnected before the old port's disconnect was handled.
      previous.port = null;
      disposeCdp(previous).catch(() => {});
    }
    const session = {
      id,
      port,
      backend: null,
      cdpAdapter: null,
      cdpKey: "",
      gen: 0,
      reusedStart: false,
    };
    nativeSessions.set(id, session);

    port.onMessage.addListener((msg) => {
      handleClientMessage(session, msg).catch((err) => {
        sendToClient(session, {
          type: "EVENT",
          gen: session.gen,
          event: { event: "error", message: err?.message || String(err) },
        });
      });
    });

    port.onDisconnect.addListener(() => {
      disposeCdp(session).catch(() => {});
      // A newer port for this tab owns the id (and the offscreen runtime).
      if (nativeSessions.get(id) !== session) return;
      nativeSessions.delete(id);
      if (offscreenPort) {
        try {
          offscreenPort.postMessage({ type: "CMD", sessionId: id, cmd: "disposeSession" });
        } catch {}
      }
    });
  }
});
