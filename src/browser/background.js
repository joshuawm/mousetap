// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
import { CdpJsAdapter } from "./adapters/cdp_adapter.js";
import "./registry.js";
import { SessionManager } from "./session.js";
import { DEFAULT_JS_BACKEND, getLanguageState, getSettings, installLanguage } from "./adapters/opfs_asset_store.js";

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
          justification: "Host local Linux and Go WASM debuggers.",
        });
      }
    })().finally(() => {
      creatingOffscreen = null;
    });
  }

  await creatingOffscreen;
  return await waitForPort();
}

const clients = new Map();

function forward(message) {
  const client = clients.get(message.sessionId);
  if (client?.runId === message.runId) client.port.postMessage(message);
}

const cdp = new SessionManager(async (spec, emit) =>
  new CdpJsAdapter(emit, { isTypeScript: spec.id === "typescript" }), forward);

function release(client) {
  void cdp.release(client.id);
  offscreenPort?.postMessage({ sessionId: client.id, cmd: "disposeSession" });
}

async function getJsBackendPreference() {
  if (globalThis.LC_PROFILE !== "full") return "cdp";
  try {
    return (await getSettings()).jsBackend;
  } catch {
    return DEFAULT_JS_BACKEND;
  }
}

async function openManagerTab() {
  const url = chrome.runtime.getURL("manager.html");
  const existing = await chrome.tabs.query({ url });
  if (existing.length > 0 && existing[0].id != null) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId != null) {
      await chrome.windows.update(existing[0].windowId, { focused: true }).catch(() => {});
    }
    return;
  }
  await chrome.tabs.create({ url });
}

async function route(client, message) {
  const { cmd, runId, payload } = message;
  let effectivePayload = payload;
  if (cmd === "start") {
    const spec = globalThis.LC_LANGUAGES[payload.language];
    if (!spec) throw new Error("Unsupported language");
    let backend = spec.backend === "cdp" ? "cdp" : "offscreen";
    if (spec.backend === "cdp" && (spec.id === "javascript" || spec.id === "typescript")) {
      const pref = await getJsBackendPreference();
      if (pref === "qjs") {
        backend = "offscreen";
        effectivePayload = { ...payload, jsBackend: "qjs" };
      }
    }
    if (client.backend && backend !== client.backend) release(client);
    client.backend = backend;
    client.runId = runId;
  }
  if (client.runId !== runId) return;
  const request = { ...message, payload: effectivePayload, sessionId: client.id };
  if (client.backend === "cdp") {
    void cdp.handle(request, globalThis.LC_LANGUAGES[payload.language]);
  } else if ((cmd === "stop" || cmd === "quit") && !offscreenPort) {
    client.runId = null;
    client.port.postMessage({ ...request, type: "EVENT", event: { event: "cancelled" } });
  } else {
    const target = offscreenPort || await ensureOffscreenPort();
    if (client.runId === runId && clients.has(client.id)) target.postMessage(request);
  }
}

chrome.action.onClicked.addListener(tab => {
  if (globalThis.LC_PROFILE === "full") return openManagerTab();
  if (globalThis.LC_PROFILE === "store") return chrome.runtime.openOptionsPage();
  if (tab.id != null) chrome.tabs.sendMessage(tab.id, { type: "OPEN_DEBUG" }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (globalThis.LC_PROFILE === "full" && message?.type === "LANGUAGE_STATUS") {
    getLanguageState(message.language).then(
      info => sendResponse(info && { status: info.status, missingBytes: info.missingBytes }),
      () => sendResponse(null),
    );
    return true;
  }
  if (globalThis.LC_PROFILE === "full" && message?.type === "OPEN_LANGUAGE_MANAGER") {
    void openManagerTab();
    sendResponse({ ok: true });
    return;
  }
  if (message?.type === "RESET_OFFSCREEN_SESSIONS") {
    offscreenPort?.postMessage({ cmd: "disposeAll" });
    sendResponse({ ok: true });
  }
});

chrome.runtime.onConnect.addListener(port => {
  if (globalThis.LC_PROFILE === "full" && port.name === "lc-language-install") {
    const controller = new AbortController();
    port.onDisconnect.addListener(() => controller.abort());
    const start = async ({ language }) => {
      port.onMessage.removeListener(start);
      let lastProgress = 0;
      try {
        await installLanguage(language, {
          signal: controller.signal,
          onProgress(progress) {
            if (progress.phase === "verifying" || Date.now() - lastProgress >= 150) {
              lastProgress = Date.now();
              port.postMessage({ progress });
            }
          },
        });
        if (!controller.signal.aborted) port.postMessage({ done: true });
      } catch (error) {
        if (!controller.signal.aborted) port.postMessage({ error: error.message });
      }
    };
    port.onMessage.addListener(start);
    return;
  }
  if (port.name === "lc-debug-offscreen") {
    offscreenPort = port;
    resolveOffscreenWaiters(port);
    port.onMessage.addListener(forward);
    port.onDisconnect.addListener(() => {
      if (offscreenPort !== port) return;
      offscreenPort = null;
      for (const client of clients.values()) {
        if (client.backend === "offscreen") client.port.disconnect();
      }
    });
    return;
  }
  if (port.name !== "lc-debug-native") return;
  const id = crypto.randomUUID();
  const client = { id, port, runId: null, backend: null };
  clients.set(id, client);
  port.onMessage.addListener(message => {
    if (message.cmd === "heartbeat") return;
    route(client, message).catch(error => {
      forward({ type: "EVENT", sessionId: id, runId: message.runId, event: { event: "error", message: String(error) } });
    });
  });
  port.onDisconnect.addListener(() => {
    clients.delete(id);
    release(client);
  });
});

// ============================================================================
