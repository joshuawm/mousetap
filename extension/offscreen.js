// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// Headless Offscreen Runtime: runs BrowserJsAdapter, BrowserGoAdapter, and
// UnkernelAdapter (Python/Java/C++/C/Rust) inside an isolated chrome-extension://
// document with COOP/COEP + Web Workers + WASM, communicating with background.js
// over a long-lived chrome.runtime Port.

import {
  BrowserJsAdapter,
  DEFAULT_UNKERNEL_CONFIG,
  UnkernelAdapter,
  loadGoAdapter,
} from "./adapters.js";

// Per-session state keyed by sessionId (usually tabId).
// Each session can warm-reuse its own adapter across repeated Debug runs.
const sessions = new Map();

let port = null;

function post(msg) {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch (err) {
    console.warn("[lc-debug:offscreen] postMessage failed:", err);
  }
}

function getSession(sessionId) {
  let s = sessions.get(sessionId);
  if (!s) {
    s = {
      adapter: null,
      adapterKey: "",
      gen: 0,
      reusedStart: false,
    };
    sessions.set(sessionId, s);
  }
  return s;
}

async function ensureAdapter(sessionId, { language, config }) {
  const s = getSession(sessionId);
  const mergedCfg = { ...DEFAULT_UNKERNEL_CONFIG, ...(config || {}) };
  const langGroup = language === "c" || language === "cpp" ? "c_cpp" : language;
  const key =
    language === "javascript"
      ? "js"
      : language === "typescript"
        ? "ts"
        : language === "go"
          ? `go:${mergedCfg.goWasmUrl}`
          : `unkernel:${langGroup}:${mergedCfg.sdkUrl}:${mergedCfg.distroUrl}`;

  if (s.adapter && s.adapterKey === key && s.adapter.ready && s.adapter.sessionGen !== -1) {
    s.adapter.setLanguage?.(language);
    s.adapter.sessionGen = s.gen;
    s.reusedStart = true;
    return s.adapter;
  }

  if (s.adapter) {
    s.adapter.sessionGen = -1;
    await s.adapter.dispose().catch(() => {});
    s.adapter = null;
    s.adapterKey = "";
  }

  const gen = s.gen;
  s.reusedStart = false;
  let adapterRef = null;

  const onEvent = (ev) => {
    const evGen = adapterRef ? adapterRef.sessionGen : gen;
    if (evGen !== s.gen) return;
    if (s.reusedStart && ev.event !== "status") {
      const interrupted = ev.event === "exited" && ev.error === "Stopped by user";
      if (ev.event !== "ready") s.reusedStart = false;
      if (interrupted) return;
    }
    post({
      type: "ADAPTER_EVENT",
      sessionId,
      gen: s.gen,
      event: ev,
    });
  };

  let adapter;
  if (language === "javascript" || language === "typescript") {
    adapter = new BrowserJsAdapter(onEvent, { isTypeScript: language === "typescript" });
  } else if (language === "go") {
    const GoAdapter = await loadGoAdapter();
    adapter = new GoAdapter(onEvent, { wasmUrl: mergedCfg.goWasmUrl });
  } else {
    adapter = new UnkernelAdapter(onEvent, {
      language,
      config: mergedCfg,
    });
  }

  adapter.sessionGen = gen;
  adapterRef = adapter;

  if (s.gen !== gen) {
    await adapter.dispose().catch(() => {});
    throw new Error("Session cancelled.");
  }

  s.adapter = adapter;
  s.adapterKey = key;
  await adapter.init();

  if (s.gen !== gen) {
    adapter.sessionGen = -1;
    await adapter.dispose().catch(() => {});
    if (s.adapter === adapter) {
      s.adapter = null;
      s.adapterKey = "";
    }
    throw new Error("Session cancelled.");
  }

  return adapter;
}

async function handleCommand(msg) {
  const { sessionId, cmd, payload } = msg;
  const s = getSession(sessionId);

  if (cmd === "start") {
    s.gen++;
    const gen = s.gen;
    try {
      const adapter = await ensureAdapter(sessionId, {
        language: payload.language,
        config: payload.config,
      });
      if (gen !== s.gen) return;
      await adapter.send({
        cmd: "start",
        metaData: payload.metaData || {},
        code: payload.code || "",
        testCase: payload.testCase || "",
        breakpoints: Array.isArray(payload.breakpoints) ? payload.breakpoints : [],
      });
    } catch (err) {
      if (gen === s.gen) {
        post({
          type: "ADAPTER_EVENT",
          sessionId,
          gen,
          event: { event: "error", message: err?.message || String(err) },
        });
      }
    }
    return;
  }

  if (cmd === "quit") {
    s.gen++;
    if (s.adapter?.keepWarmOnStop) {
      // Soft stop: the bumped gen drops the old run's remaining events, and
      // the next `start` makes the daemon abort the paused/running program.
      // The VM, daemon and its compile cache stay warm for the next run.
      return;
    }
    if (s.adapter) {
      s.adapter.sessionGen = -1;
      const dying = s.adapter;
      s.adapter = null;
      s.adapterKey = "";
      try {
        await dying.send({ cmd: "quit" });
      } catch {}
      dying.dispose().catch(() => {});
    }
    return;
  }

  if (cmd === "disposeSession") {
    s.gen++;
    if (s.adapter) {
      s.adapter.sessionGen = -1;
      const dying = s.adapter;
      s.adapter = null;
      s.adapterKey = "";
      dying.dispose().catch(() => {});
    }
    sessions.delete(sessionId);
    return;
  }

  if (!s.adapter) {
    if (cmd === "eval") {
      post({
        type: "ADAPTER_EVENT",
        sessionId,
        gen: s.gen,
        event: { event: "evalResult", result: null, error: "No active debug session." },
      });
    } else if (cmd === "expand") {
      post({
        type: "ADAPTER_EVENT",
        sessionId,
        gen: s.gen,
        event: { event: "expandResult", reqId: payload?.reqId, ref: payload?.ref, value: null, error: "No active debug session." },
      });
    }
    return;
  }

  await s.adapter.send({ cmd, ...(payload || {}) });
}

function connectToBackground() {
  port = chrome.runtime.connect({ name: "lc-debug-offscreen" });
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "CMD") {
      handleCommand(msg).catch((err) => {
        post({
          type: "ADAPTER_EVENT",
          sessionId: msg.sessionId,
          event: { event: "error", message: err?.message || String(err) },
        });
      });
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    // Reconnect if service worker restarted while offscreen document stays alive.
    setTimeout(connectToBackground, 200);
  });
  post({ type: "OFFSCREEN_READY" });
}

connectToBackground();
